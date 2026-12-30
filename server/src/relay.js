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
import { KcpSnRewriter } from './kcp-rewrite.js';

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
    keyReady: counters.keyReady === true,
    derivedK0: counters.derivedK0 === true,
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
    udpEgressPort: counters.udpEgressPort ?? null,
    injectQueue: counters.injectQueue ?? 0,
    injectDropped: counters.injectDropped ?? 0,
    unmatchedReplies: counters.unmatchedReplies ?? 0,
    s2cDropped: counters.s2cDropped ?? 0,
    rewriter: counters.rewriter ?? null,
  };
}

function freshCounters() {
  return {
    gameFrames: 0, kcpPackets: 0, kcpMessages: 0, kcpPending: 0,
    kcpResyncs: 0, kcpAckSkips: 0, flows: 0, phase2Ready: false,
    sceneId: null, commands: {}, decodeErrors: 0, creatures: 0,
    sceneResets: 0, opaqueSync: 0, staminaPoints: 0, staminaLimit: 0,
    staminaSource: 'none', unhandledCommands: {},
    keyReady: false, derivedK0: false,
    udpEgressPort: null, injectQueue: 0, injectDropped: 0,
    unmatchedReplies: 0, s2cDropped: 0, rewriter: null,
  };
}

export function createRelay(args) {
  const flowIdleMs = Number.isFinite(args.flowIdleMs) && args.flowIdleMs > 0 ? args.flowIdleMs : FLOW_IDLE_MS;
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
    if (pendingInjections.length >= INJECT_QUEUE_CAP) {
      pendingInjections.shift();
      injectDropped += 1;
      counters.injectDropped = injectDropped;
    }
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
  // Exact KCP sequence rewriter (server/src/kcp-rewrite.js): new client sns map
  // strictly in order to server sns, injected messages take fresh sns from the
  // same space, s2c ACKs/una are translated back and ACKs for injected sns are
  // dropped. One rewriter lives for the active game session and is reset on
  // conv change, new auth, or disconnect.
  const rewriter = new KcpSnRewriter({ windowKeep: 4096 });
  let udpEgressPort = null;
  let injectDropped = 0;
  let unmatchedReplies = 0;
  let activeClient = null;
  let injectRetryTimer = null;
  let deferredFlushTimer = null;
  const FRAG_HOLD_MS = 500;
  const DEFER_FLUSH_MS = 200;
  const INJECT_MSS = 1200;
  const INJECT_QUEUE_CAP = 500;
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
  const resetSnState = () => {
    rewriter.reset();
    hiddenServerSns.clear();
    lastClientSeg = null;
    lastInjectTarget = null;
    pendingInjections.length = 0;
    if (injectRetryTimer) { clearTimeout(injectRetryTimer); injectRetryTimer = null; }
    if (deferredFlushTimer) { clearTimeout(deferredFlushTimer); deferredFlushTimer = null; }
  };
  const rewriteServerPayload = (payload) => rewriter.rewriteServer(payload);

  let decoder = args.decoder === false ? null
    : (args.decoder && typeof args.decoder === 'object' ? args.decoder
      : createDecoder({
        verbose: args.verbose === true,
        log: (line) => console.log(line),
        onInject: enqueueInjection,
        stateFile: args.stateFile,
        keyFile: args.keyFile,
        onKeyDerived: (sessionKey) => {
          try {
            fs.writeFileSync(path.join(HEREDIR, '..', 'keys-key1.bin'), sessionKey);
            console.log('[relay] stored traffic-derived session key K0 (' + sessionKey.length + 'B)');
          } catch { /* ignore */ }
        },
      }));

  let sweeperTimer = null;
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

  // Build one client->server KCP PUSH segment with the given metadata.
  const buildInjectSegment = (meta, sn, frg, chunk) => {
    const out = Buffer.alloc(SEG_HEADER_SIZE + chunk.length);
    out.writeUInt32LE(meta.conv >>> 0, 0);
    out.writeUInt32LE(meta.token >>> 0, 4);
    out[8] = CMD_PUSH;
    out[9] = frg & 0xff;
    out.writeUInt16LE(meta.wnd & 0xffff, 10);
    out.writeUInt32LE(meta.ts >>> 0, 12);
    out.writeUInt32LE(sn >>> 0, 16);
    out.writeUInt32LE(meta.una >>> 0, 20);
    out.writeUInt32LE(chunk.length, 24);
    out.writeUInt32LE(0, 28);
    chunk.copy(out, SEG_HEADER_SIZE);
    return out;
  };

  const parseLastPushMeta = (payload) => {
    try {
      const parsed = parseSegments(payload);
      if (!parsed || !parsed.segments.length) return null;
      const pushes = parsed.segments.filter((sg) => sg.cmd === CMD_PUSH);
      if (!pushes.length) return null;
      return pushes[pushes.length - 1];
    } catch { return null; }
  };

  const sendClientUdp = (payload, dst, dport, onDone) => {
    if (!udpSocket || !payload || !payload.length) return;
    udpSocket.send(payload, dport, dst, (error) => {
      if (error) {
        process.stderr.write('[relay] udp send ' + dst + ':' + dport + ': ' + error.message + '\n');
        return;
      }
      if (onDone) onDone();
    });
  };

  const scheduleInjectRetry = (ms) => {
    if (injectRetryTimer) return;
    injectRetryTimer = setTimeout(() => {
      injectRetryTimer = null;
      if (!closed) flushInjections();
    }, ms);
    injectRetryTimer.unref?.();
  };

  flushInjections = () => {
    if (!pendingInjections.length) return;
    if (!udpSocket || !lastClientSeg || !lastInjectTarget) return;
    if (rewriter.baseClientSn === null || rewriter.nextServerSn === null) return;
    if (decoder?.isSceneLoadingNow && decoder.isSceneLoadingNow()
        && !(decoder?.allowInjectWhileSceneLoading && decoder.allowInjectWhileSceneLoading())) return;
    if (rewriter.hasOpenFragmentGroup()) {
      if (!rewriter.expireStaleFragments(FRAG_HOLD_MS)) {
        scheduleInjectRetry(40);
        return;
      }
      console.log('[relay] fragment hold expired after ' + FRAG_HOLD_MS + 'ms; resuming injections');
    }
    const { dst, dport } = lastInjectTarget;
    while (pendingInjections.length) {
      const frame = pendingInjections.shift();
      const wire = decoder?.xorOut ? decoder.xorOut(frame) : frame;
      const total = Math.max(1, Math.ceil(wire.length / INJECT_MSS));
      const sns = [];
      for (let i = 0; i < total; i += 1) sns.push(rewriter.allocateInjectSn());
      for (let i = 0; i < total; i += 1) {
        const chunk = wire.subarray(i * INJECT_MSS, Math.min(wire.length, (i + 1) * INJECT_MSS));
        const frg = total - 1 - i;
        const datagram = buildInjectSegment(lastClientSeg, sns[i], frg, chunk);
        udpSocket.send(datagram, dport, dst, (error) => {
          if (error) process.stderr.write('[relay] inject send ' + dst + ':' + dport + ': ' + error.message + '\n');
          else if (args.verbose) console.log('[relay] injected ' + frame.length + 'B frame sn=' + sns[i] + ' frg=' + frg);
        });
      }
    }
  };

  const sendLine = (socket, obj) => {
    if (socket.destroyed || !socket.writable) return;
    try { socket.write(`${JSON.stringify(obj)}\n`); } catch { /* peer gone */ }
  };

  const closeAll = () => {
    if (closed) return;
    closed = true;
    if (sweeperTimer) { clearInterval(sweeperTimer); sweeperTimer = null; }
    stopAllFlows();
    resetSnState();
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
    // kcpnet control header (20 bytes): [0..3]type [4..7]token/conv [8..11]conv/session [12..15]session word
    if (buf.length >= 12 && (buf[0] === 0 && buf[1] === 0)) {
      return {
        kind: 'ctrl', conv: buf.readUInt32LE(4), token: buf.readUInt32LE(8),
        sessionWord: buf.length >= 16 ? buf.readUInt32LE(12) : null,
      };
    }
    return { kind: 'raw', conv: null, token: null, sessionWord: null };
  };

  const onUdpReply = (payload, rinfo) => {
    const meta = describePayload(payload);
    let best = null;
    let latest = null;
    for (const flow of flows.values()) {
      if (flow.dst !== rinfo.address || flow.dport !== rinfo.port) continue;
      if (!latest || flow.lastSeen > latest.lastSeen) latest = flow;
      if (meta.kind === 'kcp') {
        // KCP data/ACK must match the exact session (word0 + word4) of the flow.
        if (flow.conv !== meta.conv || flow.token !== meta.token) continue;
      } else if (meta.kind === 'ctrl') {
        // 20-byte handshake: the server reply carries the same session word at
        // bytes 12..15 as the client hello, while its bytes 8..11 are the new
        // session conv (not a token echo). Match by that session word.
        const sameSession = meta.sessionWord !== null && flow.sessionWord === meta.sessionWord;
        const sameToken = meta.token !== null && flow.token === meta.token && flow.token !== 0;
        if (!sameSession && !sameToken) continue;
      } else {
        continue;
      }
      if (!best || flow.lastSeen > best.lastSeen) best = flow;
    }
    // Control/handshake replies have no client port to correlate beyond the
    // server endpoint: fall back to the newest flow to that endpoint. KCP stays
    // strictly matched so a foreign session can never leak into a flow.
    const flow = best || (meta.kind !== 'kcp' ? latest : null);
    if (!flow) {
      unmatchedReplies += 1;
      counters.unmatchedReplies = unmatchedReplies;
      return;
    }
    flow.lastSeen = Date.now();
    total.packetsOut += 1;
    total.bytesOut += payload.length;
    const outPayload = rewriteServerPayload(payload);
    if (!outPayload || !outPayload.length) {
      counters.s2cDropped = (counters.s2cDropped || 0) + 1;
      return;
    }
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

  // Bind one shared egress UDP socket inside 40000-40099, scanning upward when
  // a port is busy. Never fall back to an ephemeral port: the WinDivert filter
  // excludes only 40000-40099, so any other port would capture our own packets.
  // Probe loopback availability first: on Windows a 0.0.0.0 bind can succeed
  // even while another process owns 127.0.0.1:port, and then loopback replies
  // are delivered to that other socket instead of ours.
  const probeLoopbackFree = (p) => new Promise((resolve) => {
    const probe = dgram.createSocket('udp4');
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { probe.close(); } catch { /* ignore */ }
      resolve(ok);
    };
    probe.once('error', () => finish(false));
    probe.bind(p, '127.0.0.1', () => finish(true));
  });

  const getUdp = () => {
    if (udpPromise) return udpPromise;
    udpPromise = new Promise((resolve, reject) => {
      const base = Number.isInteger(args.udpBindPort) ? args.udpBindPort : UDP_BIND_PORT_DEFAULT;
      if (base < 40000 || base > 40099) {
        reject(new Error('udp egress port must be inside 40000-40099'));
        return;
      }
      let port = base;
      const tryBind = async () => {
        if (port > 40099) {
          reject(new Error('no free UDP egress port in 40000-40099'));
          return;
        }
        const loopbackFree = await probeLoopbackFree(port);
        if (!loopbackFree) { port += 1; tryBind(); return; }
        const socket = dgram.createSocket('udp4');
        let settled = false;
        const onBindError = (error) => {
          if (settled) return;
          settled = true;
          process.stderr.write('[relay] udp bind ' + port + ' failed: ' + error.message + '\n');
          try { socket.close(); } catch { /* ignore */ }
          port += 1;
          tryBind();
        };
        socket.once('error', onBindError);
        socket.bind(port, () => {
          if (settled) { try { socket.close(); } catch { /* ignore */ } return; }
          settled = true;
          socket.removeListener('error', onBindError);
          socket.on('error', (error) => process.stderr.write('[relay] udp: ' + error.message + '\n'));
          socket.on('message', onUdpReply);
          udpSocket = socket;
          udpEgressPort = socket.address().port;
          counters.udpEgressPort = udpEgressPort;
          console.log('[relay] shared UDP egress bound to port ' + udpEgressPort);
          resolve(socket);
        });
      };
      tryBind();
    });
    return udpPromise;
  };

  const stopAllFlows = () => {
    flows.clear();
    counters.flows = 0;
    if (injectRetryTimer) { clearTimeout(injectRetryTimer); injectRetryTimer = null; }
    if (deferredFlushTimer) { clearTimeout(deferredFlushTimer); deferredFlushTimer = null; }
    try { udpSocket?.close(); } catch { /* ignore */ }
    udpSocket = null;
    udpPromise = null;
    udpEgressPort = null;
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
    if (meta.kind === 'ctrl' && meta.sessionWord !== null && meta.sessionWord !== undefined) flow.sessionWord = meta.sessionWord;
    return flow;
  };

  const handleMessage = (conn, line) => {
    const client = conn.socket;
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || typeof message !== 'object') return;
    if (!conn.authed) {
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
      conn.authed = true;
      conn.token = message.token;
      if (activeClient && activeClient !== client) {
        for (const [key, flow] of flows) {
          if (flow.client !== client) closeFlow(key);
        }
        resetSnState();
      }
      activeClient = client;
      sendLine(client, { type: 'welcome', version: 1, udpEgressPort });
      console.log('[relay] client authenticated ' + client.remoteAddress + ':' + client.remotePort);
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
      touchDecoder('c2s', { src, sport, dst, dport, payload, family: 'udp4' });
      const resetsBefore = rewriter.stats.resets;
      const rewritten = rewriter.rewriteClient(payload);
      if (rewriter.stats.resets !== resetsBefore) {
        hiddenServerSns.clear();
        lastClientSeg = null;
        lastInjectTarget = null;
      }
      if (rewritten && rewritten.length) {
        const meta = parseLastPushMeta(rewritten);
        if (meta) {
          lastClientSeg = meta;
          lastInjectTarget = { dst, dport };
        }
        getUdp().then((socket) => {
          if (!socket) return;
          socket.send(rewritten, dport, dst, (error) => {
            if (error) {
              process.stderr.write('[relay] udp send ' + dst + ':' + dport + ': ' + error.message + '\n');
              return;
            }
            if (flushInjections) flushInjections();
          });
        }).catch((error) => process.stderr.write('[relay] udp egress: ' + error.message + '\n'));
      }
      if (rewriter.hasDeferredClient() && !deferredFlushTimer) {
        deferredFlushTimer = setTimeout(() => {
          deferredFlushTimer = null;
          if (closed) return;
          const flushed = rewriter.flushDeferredClient();
          if (flushed && flushed.length && lastInjectTarget) {
            const meta = parseLastPushMeta(flushed);
            if (meta) lastClientSeg = meta;
            sendClientUdp(flushed, lastInjectTarget.dst, lastInjectTarget.dport, () => { if (flushInjections) flushInjections(); });
          }
        }, DEFER_FLUSH_MS);
        deferredFlushTimer.unref?.();
      }
      return;
    }
    if (message.type === 'key') {
      const key = Buffer.from(typeof message.key === 'string' ? message.key : '', 'base64');
      if (key.length) {
        if (message.key2 || message.flag !== undefined) {
          const key2 = Buffer.from(typeof message.key2 === 'string' ? message.key2 : '', 'base64');
          decoder?.setKeys?.({ key1: key, key2, flag: message.flag });
        } else {
          decoder?.setKey?.(key);
        }
        try { fs.writeFileSync(path.join(HEREDIR, '..', 'keys-key1.bin'), key); } catch { /* ignore */ }
        console.log('[relay] decoder key updated (' + key.length + 'B)');
      }
      return;
    }
    if (message.type === 'status') {
      if (decoder?.snapshot) {
        try { Object.assign(counters, decoder.snapshot()); } catch { /* ignore */ }
      }
      counters.udpEgressPort = udpEgressPort;
      counters.injectQueue = pendingInjections.length;
      counters.injectDropped = injectDropped;
      counters.unmatchedReplies = unmatchedReplies;
      counters.rewriter = rewriter.snapshotStats();
      sendLine(client, makeStatus(counters));
      return;
    }
  };

  let server = null;
  const onConnection = (socket) => {
    const conn = { authed: false, token: null, socket };
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (line) handleMessage(conn, line);
      }
    });
    socket.on('error', (error) => {
      process.stderr.write('[relay] client error: ' + error.message + '\n');
    });
    socket.on('close', () => {
      for (const [key, flow] of flows) {
        if (flow.client === socket) closeFlow(key);
      }
      if (activeClient === socket) {
        activeClient = null;
        resetSnState();
      }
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
    await getUdp();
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
    sweeperTimer = setInterval(() => {
      const cutoff = Date.now() - flowIdleMs;
      for (const [key, flow] of flows) {
        if (flow.lastSeen < cutoff) closeFlow(key);
      }
    }, Math.max(1000, Math.min(30000, flowIdleMs)));
    sweeperTimer.unref?.();
    return { server, counters, total, decoder, udpEgressPort };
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
  if (!Number.isInteger(args.udpBindPort) || args.udpBindPort < 40000 || args.udpBindPort > 40099) {
    throw new Error('--udp-bind-port must be inside 40000-40099');
  }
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
