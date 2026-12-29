#!/usr/bin/env node
// Local relay server for the PetitPlanet capture client.
//
// Speaks the same newline-delimited JSON tunnel protocol as the old remote
// relay, but runs entirely on this PC:
//
//   client (local-proxy.js) --TCP/TLS--> this process --UDP--> real game server
//
// Protocol (one JSON object per line):
//   C->S  {"type":"hello","token":"..."}
//   S->C  {"type":"welcome","version":1}  |  {"type":"error","message":"..."}
//   C->S  {"type":"c2s","src","sport","dst","dport","data":base64}
//   S->C  {"type":"s2c","src","sport","dst","dport","data":base64}
//   C->S  {"type":"status"}
//   S->C  {"type":"status", ...counters }
//
// The UDP payloads are forwarded verbatim in both directions; the game's own
// KCP/protobuf session stays end-to-end between the game client and the game
// server. Forwarded packets are also handed to an optional decoder hook
// (server/src/decoder.js) which may inspect them to feed the local map.
import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import dgram from 'node:dgram';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDecoder } from './decoder.js';
import { parseSegments, CMD_PUSH, SEG_HEADER_SIZE } from './kcp.js';

const HEREDIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HEREDIR, '..', '..');
const CONFIG_PATH = path.join(ROOT, 'client-config.json');
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 9443;
const FLOW_IDLE_MS = 120000;
// Keeps in step with RESERVED_SRC_PORT_* in client/local-proxy.js: the
// WinDivert filter excludes this source port range so the relay's own outbound
// UDP packets are never captured as game traffic (that used to loop forever).
const UDP_BIND_PORT_DEFAULT = 40000;

const HELP = `
Local relay server for the mheiris capture tool.

Usage:
  node server/src/relay.js [options]

Options:
  --host <addr>        listen address, default 127.0.0.1 (loopback only)
  --port <port>        listen port, default 9443
  --token <token>      hello auth token; defaults to client-config.json
  --config <file>      client-config.json path
  --plain              plain TCP (default; loopback only)
  --tls-cert <file>    TLS certificate PEM (enables TLS when provided)
  --tls-key <file>     TLS private key PEM
  --flow-idle-ms <ms>  UDP flow idle timeout, default ${FLOW_IDLE_MS}
  --udp-bind-port <p>  relay egress UDP port, default ${UDP_BIND_PORT_DEFAULT}
                       must stay inside 40000-40099 so the capture filter
                       never sees the relay's own packets
  --dump <file>        record forwarded UDP payloads as JSONL (analysis only)
  --verbose, -v        log every frame
  --no-decoder         do not decode KCP frames or game messages
  -h, --help
`.trim();

function parsePort(value, label) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${label} must be a valid port`);
  return port;
}

function loadConfig(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

function makeStatus(counters) {
  return {
    type: 'status',
    gameFrames: counters.gameFrames,
    kcpPackets: counters.kcpPackets,
    kcpMessages: counters.kcpMessages,
    kcpPending: counters.kcpPending,
    kcpResyncs: counters.kcpResyncs,
    kcpAckSkips: counters.kcpAckSkips,
    flows: counters.flows,
    phase2Ready: counters.phase2Ready,
    sceneId: counters.sceneId,
    commands: counters.commands,
    decodeErrors: counters.decodeErrors,
    creatures: counters.creatures,
    sceneResets: counters.sceneResets,
    opaqueSync: counters.opaqueSync,
    staminaPoints: counters.staminaPoints,
    staminaLimit: counters.staminaLimit,
    staminaSource: counters.staminaSource,
    unhandledCommands: counters.unhandledCommands,
  };
}

function freshCounters() {
  return {
    gameFrames: 0, kcpPackets: 0, kcpMessages: 0, kcpPending: 0,
    kcpResyncs: 0, kcpAckSkips: 0, flows: 0, phase2Ready: false,
    sceneId: null, commands: {}, decodeErrors: 0, creatures: 0,
    sceneResets: 0, opaqueSync: 0, staminaPoints: 0, staminaLimit: 0,
    staminaSource: 'none', unhandledCommands: {},
  };
}

export function createRelay(args) {
  const counters = freshCounters();
  const total = { packetsIn: 0, packetsOut: 0, bytesIn: 0, bytesOut: 0 };
  // Frames queued for the next client->server UDP datagram. The decoder's
  // auto-capture / auto-eat logic builds a game frame and calls onInject();
  // the relay appends it to the payload of the next c2s KCP message (a second
  // frame in the same KCP message is parsed sequentially by the game server).
  const pendingInjections = [];
  let flushInjections = null;
  const enqueueInjection = (frame) => {
    if (!frame || !frame.length) return;
    pendingInjections.push(frame);
    // Do not drop crafted frames. The old cap of 5 silently discarded attacks
    // and gather requests whenever the UDP socket callback lagged.
    if (pendingInjections.length > 200) pendingInjections.shift();
    if (decoder?.debugState?.enabled) {
      try {
        const cmd = frame.length >= 4 ? frame.readUInt16BE(2) : -1;
        decoder.onRelayEvent?.(`enqueue inject cmd=${cmd} len=${frame.length} queue=${pendingInjections.length}`);
      } catch { /* ignore */ }
    }
    // Send right away when we already know the active KCP stream metadata;
    // otherwise the next client packet flushes the queue.
    if (flushInjections) flushInjections();
  };
  let lastClientSeg = null;
  let lastInjectTarget = null;

  // KCP sequence rewriting for injected client->server frames. Injected
  // messages get their own sn inserted into the client's send sequence, and
  // every later client sn is shifted up by the number of insertions; server
  // s2c `una` values are shifted back down before reaching the client. This
  // keeps both endpoints' KCP streams contiguous, so injections never make the
  // server discard a real client frame (e.g. the 5002/5014 scene-load acks).
  let c2sSnConv = null;
  let serverSnHigh = null;
  const c2sSnMap = new Map();
  const injectedSns = [];
  // Server->client KCP segments that belong to a hidden stealth-resync scene
  // packet (5041/5001/5040/5022/5015/5027/...). We cannot simply drop the
  // datagram: the client's KCP would keep the sn gap or the server would
  // retransmit the missing fragment later and the 5001 would leak through
  // (triggering the loading screen). Instead every hidden segment is replaced
  // by a harmless empty 5017 notify with the SAME KCP sn, so the client's KCP
  // stream stays contiguous and ACKs it normally.
  const hiddenServerSns = new Map();
  let hiddenWireCache = null;
  let hiddenWireCacheAt = 0;
  const hiddenServerCmd = (cmd) => (cmd >= 5000 && cmd < 5100) || cmd === 903;
  const makeReplacementSeg = (seg, data) => {
    const out = Buffer.alloc(SEG_HEADER_SIZE + data.length);
    out.writeUInt32LE(seg.conv >>> 0, 0);
    out.writeUInt32LE(seg.token >>> 0, 4);
    out[8] = CMD_PUSH;
    out[9] = 0; // frg: standalone complete KCP message
    out.writeUInt16LE(seg.wnd, 10);
    out.writeUInt32LE(seg.ts >>> 0, 12);
    out.writeUInt32LE(seg.sn >>> 0, 16);
    out.writeUInt32LE(seg.una >>> 0, 20);
    out.writeUInt32LE(data.length, 24);
    out.writeUInt32LE(0, 28);
    data.copy(out, SEG_HEADER_SIZE);
    return out;
  };
  const rewriteHiddenServerSegments = (payload, hideScene) => {
    if (!decoder?.peekServerCmd || !decoder?.harmlessWireFrame) return payload;
    let parsed = null;
    try { parsed = parseSegments(payload); } catch { return payload; }
    if (!parsed || !parsed.segments.length) return payload;
    const now = Date.now();
    if (hiddenServerSns.size > 2000) {
      for (const [sn, exp] of hiddenServerSns) if (exp <= now) hiddenServerSns.delete(sn);
    }
    let changed = false;
    const parts = [];
    const debugOn = decoder?.debugState?.enabled === true;
    for (const seg of parsed.segments) {
      const raw = payload.subarray(seg.pos, seg.pos + SEG_HEADER_SIZE + seg.len);
      let hidden = false;
      if (seg.cmd === CMD_PUSH) {
        const exp = hiddenServerSns.get(seg.sn);
        if (exp && exp > now) hidden = true;
        else if (hideScene) {
          const cmd = decoder.peekServerCmd(seg.data);
          if (cmd !== null && hiddenServerCmd(cmd)) {
            hidden = true;
            hiddenServerSns.set(seg.sn, now + 15000);
            for (let k = 1; k <= seg.frg; k += 1) hiddenServerSns.set((seg.sn + k) >>> 0, now + 15000);
            if (debugOn) {
              try {
                decoder.onRelayEvent?.(`hide s2c cmd=${cmd} sn=${seg.sn} frg=${seg.frg} len=${seg.len} -> replaced with noop 5017`);
              } catch { /* ignore */ }
            }
          }
        }
      }
      if (hidden) {
        if (!hiddenWireCache || now - hiddenWireCacheAt > 5000) {
          hiddenWireCache = decoder.harmlessWireFrame();
          hiddenWireCacheAt = now;
        }
        changed = true;
        parts.push(makeReplacementSeg(seg, hiddenWireCache));
      } else {
        parts.push(raw);
      }
    }
    return changed ? Buffer.concat(parts) : payload;
  };
  const resetSnState = (conv) => {
    c2sSnConv = conv;
    serverSnHigh = null;
    c2sSnMap.clear();
    injectedSns.length = 0;
    lastClientSeg = null;
    lastInjectTarget = null;
  };
  const countInjectedBelow = (una) => {
    let lo = 0, hi = injectedSns.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (injectedSns[mid] < una) lo = mid + 1; else hi = mid;
    }
    return lo;
  };
  const rewriteClientPayload = (payload) => {
    let parsed = null;
    try { parsed = parseSegments(payload); } catch { /* ignore */ }
    if (!parsed || !parsed.segments.length) return { payload, maxServerSn: null, seg: null };
    const pushSegs = parsed.segments.filter((s) => s.cmd === CMD_PUSH);
    const firstConv = parsed.segments[0].conv;
    if (c2sSnConv === null) c2sSnConv = firstConv;
    else if (firstConv !== c2sSnConv) resetSnState(firstConv);
    let out = payload;
    let changed = false;
    if (pushSegs.length) {
      out = Buffer.from(payload);
      const offset = injectedSns.length;
      for (const seg of pushSegs) {
        let serverSn = c2sSnMap.get(seg.sn);
        if (serverSn === undefined) {
          serverSn = (seg.sn + offset) >>> 0;
          c2sSnMap.set(seg.sn, serverSn);
          if (c2sSnMap.size > 8192) {
            const oldest = c2sSnMap.keys().next().value;
            if (oldest !== undefined) c2sSnMap.delete(oldest);
          }
        }
        if (serverSnHigh === null || serverSn > serverSnHigh) serverSnHigh = serverSn;
        if (serverSn !== seg.sn) {
          out.writeUInt32LE(serverSn, seg.pos + 16);
          changed = true;
        }
      }
    }
    return { payload: changed ? out : payload, seg: parsed.segments[parsed.segments.length - 1] };
  };
  const rewriteServerPayload = (payload) => {
    if (!injectedSns.length) return payload;
    let parsed = null;
    try { parsed = parseSegments(payload); } catch { /* ignore */ }
    if (!parsed || !parsed.segments.length) return payload;
    if (c2sSnConv !== null && parsed.segments[0].conv !== c2sSnConv) return payload;
    let out = null;
    for (const seg of parsed.segments) {
      const shifted = Math.max(0, seg.una - countInjectedBelow(seg.una));
      if (shifted === seg.una) continue;
      if (!out) out = Buffer.from(payload);
      out.writeUInt32LE(shifted >>> 0, seg.pos + 20);
    }
    return out || payload;
  };
  let decoder = args.decoder === false ? null
    : (args.decoder && typeof args.decoder === 'object' ? args.decoder
      : createDecoder({
        verbose: args.verbose === true,
        log: (line) => console.log(line),
        onInject: enqueueInjection,
        stateFile: args.stateFile,
        keyFile: args.keyFile,
      }));

  let session = null;
  let closed = false;
  let dumpStream = null;
  if (args.dump) {
    dumpStream = fs.createWriteStream(args.dump, { flags: 'a' });
    console.log(`[relay] recording raw traffic -> ${args.dump}`);
  }

  const dumpPacket = (direction, info) => {
    if (!dumpStream) return;
    try {
      dumpStream.write(`${JSON.stringify({
        at: Date.now(), dir: direction,
        src: info.src, sport: info.sport, dst: info.dst, dport: info.dport,
        len: info.payload.length,
        data: info.payload.toString('base64'),
      })}
`);
    } catch { /* ignore disk errors */ }
  };

  const touchDecoder = (direction, info) => {
    dumpPacket(direction, info);
    if (!decoder) return;
    try {
      if (direction === 'c2s') decoder.onClientPacket?.(info);
      else decoder.onServerPacket?.(info);
    } catch (error) {
      process.stderr.write(`[relay] decoder error: ${error.message}
`);
    }
  };

  // Build a standalone client->server KCP datagram carrying `frame` as a new
  // message: reuses the conv/token/wnd/una of the last real client segment and
  // takes the client's next send sequence number (the client's own next
  // message with that sn is then treated as a duplicate by the server, which
  // only loses one ordinary sync frame).
  const buildInjectDatagram = (meta, sn, frame) => {
    const out = Buffer.alloc(SEG_HEADER_SIZE + frame.length);
    out.writeUInt32LE(meta.conv >>> 0, 0);
    out.writeUInt32LE(meta.token >>> 0, 4);
    out[8] = CMD_PUSH;
    out[9] = 0;
    out.writeUInt16LE(meta.wnd & 0xffff, 10);
    out.writeUInt32LE(meta.ts >>> 0, 12);
    out.writeUInt32LE(sn >>> 0, 16);
    out.writeUInt32LE(meta.una >>> 0, 20);
    out.writeUInt32LE(frame.length, 24);
    out.writeUInt32LE(0, 28);
    frame.copy(out, SEG_HEADER_SIZE);
    return out;
  };

  flushInjections = () => {
    if (!pendingInjections.length) return;
    if (!udpSocket || !lastClientSeg || !lastInjectTarget) return;
    if (serverSnHigh === null || c2sSnConv === null) return;
    if (decoder?.isSceneLoadingNow && decoder.isSceneLoadingNow()
        && !(decoder?.allowInjectWhileSceneLoading && decoder.allowInjectWhileSceneLoading())) return;
    const { dst, dport } = lastInjectTarget;
    while (pendingInjections.length) {
      const frame = pendingInjections.shift();
      const sn = (serverSnHigh + 1) >>> 0;
      serverSnHigh = sn;
      injectedSns.push(sn);
      const wire = decoder?.xorOut ? decoder.xorOut(frame) : frame;
      const datagram = buildInjectDatagram(lastClientSeg, sn, wire);
      udpSocket.send(datagram, dport, dst, (error) => {
        if (error) process.stderr.write(`[relay] inject send ${dst}:${dport}: ${error.message}\n`);
        // Per-frame logs would bury the CLI status line; only with --verbose.
        else if (args.verbose) console.log(`[relay] injected ${frame.length}B frame sn=${sn}`);
      });
    }
  };

  const sendLine = (socket, obj) => {
    if (socket.destroyed || !socket.writable) return;
    try { socket.write(`${JSON.stringify(obj)}\n`); } catch { /* peer gone */ }
  };

  const closeAll = () => {
    if (closed) return;
    closed = true;
    stopAllFlows();
    try { server?.close(); } catch { /* ignore */ }
    try { dumpStream?.end(); } catch { /* ignore */ }
  };

  // Every forwarded flow shares one egress UDP socket bound to a fixed port.
  // A dgram socket per flow exhausted the local ephemeral ports whenever the
  // game reconnected a lot; replies are matched back by conv/token instead.
  const flows = new Map();
  let udpSocket = null;
  let udpPromise = null;

  const describePayload = (buf) => {
    // kcpnet data header (32 bytes): [0]conv u32le [4]token u32le [8]cmd (0x51 PUSH/0x52 ACK/0x53 WASK/0x54 WINS)
    if (buf.length >= 32) {
      const cmd = buf[8];
      if (cmd >= 0x51 && cmd <= 0x54) {
        return { kind: 'kcp', conv: buf.readUInt32LE(0), token: buf.readUInt32LE(4) };
      }
    }
    // kcpnet control header (20 bytes): [0..3]type [4..7]conv [8..11]token ...
    if (buf.length >= 12 && (buf[0] === 0 && buf[1] === 0)) {
      return { kind: 'ctrl', conv: buf.readUInt32LE(4), token: buf.readUInt32LE(8) };
    }
    return { kind: 'raw', conv: null, token: null };
  };

  const onUdpReply = (payload, rinfo) => {
    const meta = describePayload(payload);
    let best = null;
    let latest = null;
    for (const flow of flows.values()) {
      if (flow.dst !== rinfo.address || flow.dport !== rinfo.port) continue;
      if (!latest || flow.lastSeen > latest.lastSeen) latest = flow;
      const sameConv = meta.conv !== null && flow.conv === meta.conv && flow.token === meta.token;
      const sameToken = meta.token !== null && flow.token === meta.token;
      if (sameConv || (meta.kind !== 'kcp' && sameToken)) {
        if (!best || flow.lastSeen > best.lastSeen) best = flow;
      }
    }
    const flow = best || latest;
    if (!flow) return;
    flow.lastSeen = Date.now();
    total.packetsOut += 1;
    total.bytesOut += payload.length;
    const outPayload = rewriteServerPayload(payload);
    const pkt = {
      src: flow.dst, sport: flow.dport, // game server -> game client
      dst: flow.src, dport: flow.sport,
      data: outPayload.toString('base64'),
    };
    const hideScene = decoder?.isStealthHideNow ? decoder.isStealthHideNow() : false;
    touchDecoder('s2c', { ...pkt, payload: outPayload, family: 'udp4' });
    let clientPayload = outPayload;
    try { clientPayload = rewriteHiddenServerSegments(outPayload, hideScene); } catch { /* keep original on error */ }
    if (clientPayload !== outPayload) pkt.data = clientPayload.toString('base64');
    if (decoder?.consumeSuppressServerFrame) decoder.consumeSuppressServerFrame();
    // A real visible scene load just started: drop stale queued injections so
    // they cannot land on top of the client's enter-scene handshake.
    if (!hideScene && !(decoder?.isStealthHideNow && decoder.isStealthHideNow())
        && decoder?.isSceneLoadingNow && decoder.isSceneLoadingNow()) pendingInjections.length = 0;
    sendLine(flow.client, { type: 's2c', ...pkt });
  };

  const getUdp = () => {
    if (udpPromise) return udpPromise;
    udpPromise = new Promise((resolve) => {
      const bindAt = (port, allowFallback) => {
        const socket = dgram.createSocket('udp4');
        const onBindError = (error) => {
          process.stderr.write(`[relay] udp bind ${port} failed: ${error.message}\n`);
          try { socket.close(); } catch { /* ignore */ }
          if (allowFallback) bindAt(0, false);
        };
        socket.once('error', onBindError);
        socket.bind(port, () => {
          socket.removeListener('error', onBindError);
          socket.on('error', (error) => process.stderr.write(`[relay] udp: ${error.message}\n`));
          socket.on('message', onUdpReply);
          udpSocket = socket;
          console.log(`[relay] shared UDP egress bound to port ${socket.address().port}`);
          resolve(socket);
        });
      };
      bindAt(args.udpBindPort ?? UDP_BIND_PORT_DEFAULT, true);
    });
    return udpPromise;
  };

  const stopAllFlows = () => {
    flows.clear();
    counters.flows = 0;
    try { udpSocket?.close(); } catch { /* ignore */ }
    udpSocket = null;
    udpPromise = null;
  };

  const closeFlow = (key) => {
    if (!flows.delete(key)) return;
    counters.flows = flows.size;
  };

  const touchFlow = (client, message, payload) => {
    const key = `${message.src}|${message.sport}|${message.dst}|${message.dport}`;
    const now = Date.now();
    let flow = flows.get(key);
    if (!flow) {
      flow = {
        key,
        src: message.src, sport: message.sport,
        dst: message.dst, dport: message.dport,
        conv: null, token: null,
        lastSeen: now,
        client,
      };
      flows.set(key, flow);
      counters.flows = flows.size;
    }
    flow.lastSeen = now;
    flow.client = client;
    const meta = describePayload(payload);
    if (meta.conv !== null) flow.conv = meta.conv;
    if (meta.token !== null) flow.token = meta.token;
    return flow;
  };

  const handleMessage = (client, line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || typeof message !== 'object') return;
    if (!session.authed) {
      if (message.type !== 'hello') {
        sendLine(client, { type: 'error', message: 'expected hello' });
        client.destroy();
        return;
      }
      if (args.token && message.token !== args.token) {
        sendLine(client, { type: 'error', message: 'invalid token' });
        client.destroy();
        return;
      }
      session.authed = true;
      session.token = message.token;
      sendLine(client, { type: 'welcome', version: 1 });
      console.log(`[relay] client authenticated ${client.remoteAddress}:${client.remotePort}`);
      return;
    }
    if (message.type === 'c2s') {
      const { src, sport, dst, dport } = message;
      const payload = Buffer.from(message.data || '', 'base64');
      if (!src || !dst || !payload.length) return;
      if (!Number.isInteger(sport) || !Number.isInteger(dport)) return;
      touchFlow(client, { src, sport, dst, dport }, payload);
      total.packetsIn += 1;
      total.bytesIn += payload.length;
      touchDecoder('c2s', {
        src, sport, dst, dport, payload, family: 'udp4',
      });
      const rewritten = rewriteClientPayload(payload);
      if (rewritten.seg) {
        lastClientSeg = rewritten.seg;
        lastInjectTarget = { dst, dport };
      }
      getUdp().then((socket) => {
        socket.send(rewritten.payload, dport, dst, (error) => {
          if (error) { process.stderr.write(`[relay] udp send ${dst}:${dport}: ${error.message}
`); return; }
          if (flushInjections) flushInjections();
        });
      });
      return;
    }
    if (message.type === 'key') {
      // Packet XOR table measured from the live game by the (elevated) client.
      const key = Buffer.from(typeof message.key === 'string' ? message.key : '', 'base64');
      if (key.length) {
        decoder?.setKey?.(key);
        try { fs.writeFileSync(path.join(HEREDIR, '..', 'keys-key1.bin'), key); } catch { /* ignore */ }
        console.log(`[relay] decoder key updated (${key.length}B)`);
      }
      return;
    }
    if (message.type === 'status') {
      if (decoder?.snapshot) {
        try { Object.assign(counters, decoder.snapshot()); } catch { /* ignore */ }
      }
      sendLine(client, makeStatus(counters));
      return;
    }
  };

  let server = null;
  const onConnection = (socket) => {
    const client = socket;
    session = { authed: false, socket: client };
    let buffer = '';
    client.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (line) handleMessage(client, line);
      }
    });
    client.on('error', (error) => {
      process.stderr.write(`[relay] client error: ${error.message}\n`);
    });
    client.on('close', () => {
      for (const [key, flow] of flows) {
        if (flow.client === client) closeFlow(key);
      }
      if (session?.socket === client) session = null;
    });
  };

  const control = {
    counters,
    setAutoCapture: (opts) => (decoder?.setAutoCapture ? decoder.setAutoCapture(opts) : null),
    setAutoGather: (opts) => (decoder?.setAutoGather ? decoder.setAutoGather(opts) : null),
    get autoGatherState() { return decoder?.autoGatherState || null; },
    setAutoWater: (opts) => (decoder?.setAutoWater ? decoder.setAutoWater(opts) : null),
    get autoWaterState() { return decoder?.autoWaterState || null; },
    startGatherLearn: (category) => (decoder?.startGatherLearn ? decoder.startGatherLearn(category) : null),
    cancelGatherLearn: () => (decoder?.cancelGatherLearn ? decoder.cancelGatherLearn() : null),
    setAutoEat: (opts) => (decoder?.setAutoEat ? decoder.setAutoEat(opts) : null),
    setAutoCook: (opts) => (decoder?.setAutoCook ? decoder.setAutoCook(opts) : null),
    cookNow: (recipeId) => (decoder?.cookNow ? decoder.cookNow(recipeId) : { ok: false, error: 'decoder not ready' }),
    applyDefaultLoop: () => (decoder?.applyDefaultLoop ? decoder.applyDefaultLoop() : null),
    get defaultLoop() { return decoder?.defaultLoop || null; },
    setAutoRefresh: (opts) => (decoder?.setAutoRefresh ? decoder.setAutoRefresh(opts) : null),
    setReloadMode: (mode) => (decoder?.setReloadMode ? decoder.setReloadMode(mode) : null),
    refreshSceneNow: (opts) => (decoder?.refreshSceneNow ? decoder.refreshSceneNow(opts || {}) : null),
    setRapidSync: (opts) => (decoder?.setRapidSync ? decoder.setRapidSync(opts) : null),
    fastTravelTo: (pointId) => (decoder?.fastTravelTo ? decoder.fastTravelTo(pointId) : { ok: false, error: 'decoder not ready' }),
    setFastTravelLabel: (pointId, label) => (decoder?.setFastTravelLabel ? decoder.setFastTravelLabel(pointId, label) : null),
    deleteFastTravelPoint: (pointId) => (decoder?.deleteFastTravelPoint ? decoder.deleteFastTravelPoint(pointId) : { ok: false, error: 'decoder not ready' }),
    get fastTravelState() { return decoder?.fastTravelState || { points: [] }; },
    triggerRapidSyncNow: () => (decoder?.triggerRapidSyncNow ? decoder.triggerRapidSyncNow() : null),
    inject: enqueueInjection,
    setDebug: (opts) => (decoder?.setDebug ? decoder.setDebug(opts) : null),
    clearDebugLogs: () => (decoder?.clearDebugLogs ? decoder.clearDebugLogs() : null),
  };

  const start = async () => {
    if (args.tlsCert && args.tlsKey) {
      server = tls.createServer({
        cert: fs.readFileSync(args.tlsCert),
        key: fs.readFileSync(args.tlsKey),
      }, onConnection);
      console.log(`[relay] TLS listening on ${args.host}:${args.port}`);
    } else {
      server = net.createServer(onConnection);
      console.log(`[relay] plain TCP listening on ${args.host}:${args.port} (loopback only)`);
    }
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(args.port, args.host, resolve);
    });
    const sweeper = setInterval(() => {
      const cutoff = Date.now() - args.flowIdleMs;
      for (const [key, flow] of flows) {
        if (flow.lastSeen < cutoff) closeFlow(key);
      }
    }, Math.max(1000, Math.min(30000, args.flowIdleMs)));
    sweeper.unref?.();
    return { server, counters, total, decoder };
  };

  return {
    start,
    stop: closeAll,
    counters,
    total,
    control,
    inject: enqueueInjection,
    setDecoder(instance) { decoder = instance; },
    get decoder() { return decoder; },
  };
}

async function main() {
  const config = loadConfig(CONFIG_PATH);
  const args = {
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
    token: config.token || process.env.PP_TUNNEL_TOKEN || null,
    config: CONFIG_PATH,
    plain: true,
    tlsCert: null,
    tlsKey: null,
    flowIdleMs: FLOW_IDLE_MS,
    udpBindPort: UDP_BIND_PORT_DEFAULT,
    dump: null,
    verbose: false,
    decoder: true,
    help: false,
  };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`missing value for ${arg}`);
      return argv[i];
    };
    if (arg === '--host') args.host = next();
    else if (arg === '--port') args.port = parsePort(next(), '--port');
    else if (arg === '--token') args.token = next();
    else if (arg === '--config') args.config = path.resolve(next());
    else if (arg === '--plain') args.plain = true;
    else if (arg === '--tls-cert') args.tlsCert = path.resolve(next());
    else if (arg === '--tls-key') args.tlsKey = path.resolve(next());
    else if (arg === '--flow-idle-ms') args.flowIdleMs = Number(next());
    else if (arg === '--udp-bind-port') args.udpBindPort = Number(next());
    else if (arg === '--dump') args.dump = path.resolve(next());
    else if (arg === '--verbose' || arg === '-v') args.verbose = true;
    else if (arg === '--no-decoder') args.decoder = false;
    else if (arg === '-h' || arg === '--help') args.help = true;
    else throw new Error(`unknown option: ${arg}`);
  }
  if (args.help) { console.log(HELP); return; }
  if (args.config !== CONFIG_PATH) Object.assign(args, { token: args.token || loadConfig(args.config).token });
  if (!args.token) throw new Error('missing token (client-config.json or --token)');
  if (args.tlsCert || args.tlsKey) {
    if (!args.tlsCert || !args.tlsKey) throw new Error('--tls-cert and --tls-key must be given together');
  }
  const relay = createRelay(args);
  try {
    await relay.start();
  } catch (error) {
    console.error(`error: ${error.message}`);
    process.exitCode = 1;
    return;
  }
  const shutdown = () => relay.stop();
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((error) => {
    console.error(`error: ${error.message}`);
    process.exitCode = 1;
  });
}
