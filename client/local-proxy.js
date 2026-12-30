#!/usr/bin/env node
// Local process-scoped proxy (no TUN, no IP-prefix routing).
//
// WinDivert's network layer cannot evaluate processId, so this program asks
// Windows for the UDP sockets owned by the game process and builds a
// WinDivert filter from those source ports (plus the game server port).
// The original outbound packets are dropped locally; the remote relay owns
// the game-server session and the replies are injected back as inbound IP
// packets through WinDivert.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import tls from 'node:tls';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { X509Certificate } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseIpPacket, buildIpPacket } from '../shared/ip-udp.js';
import { KeyReaderService } from './key-reader.js';

const execFileAsync = promisify(execFile);
const HEREDIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_HELPER = path.resolve(HEREDIR, 'helpers', 'windivert', 'windivert-pipe.exe');

const HELP = `
Process-scoped local proxy (intercepts the game's own UDP sockets, no IP routing).

Usage:
  node client/local-proxy.js --server <host> --token <token> ^
    --process PetitPlanet

Options:
  --server <host>        relay address (required)
  --port <port>          relay port, default 9443
  --token <token>        relay auth token; PP_TUNNEL_TOKEN also works
  --process <name>       process name, repeatable; default PetitPlanet
  --process-id <pid>     explicit process id (testing), repeatable
  --game-port <port>     extra fixed UDP destination port, repeatable
  --bootstrap-port <port> fixed destination port guard, default 5341
  --no-bootstrap         drop the destination-port guard
  --udp-port <port>      explicit local UDP source port to capture (debug)
  --refresh-ms <ms>      how often to re-query the game's UDP sockets, default 750
  --remote-status-ms <ms> status poll interval, default 5000; 0 = off
  --helper <exe>         WinDivert helper, default client/helpers/windivert/windivert-pipe.exe
  --plain                plain TCP (loopback only)
  --tls-ca <file>        relay TLS certificate
  --tls-server-name <n>  certificate name to validate
  --tls-insecure         skip certificate validation (testing only)
  -h, --help

Notes:
  * Needs Administrator (WinDivert driver and packet capture).
  * WinDivert cannot filter by processId at the network layer, so this tool
    combines a destination-port guard with the UDP source ports the game
    process currently owns. It does not depend on the game server IP.
  * Start it before the game, or change scene once afterwards so a fresh
    scene packet is captured.
  * Only UDP is intercepted; TCP login traffic still goes out normally.
`.trim();

function parsePort(value, label) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${label} must be a valid port`);
  return port;
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function loadCa(file) {
  if (!file) return undefined;
  const raw = fs.readFileSync(file);
  try {
    return new X509Certificate(raw).toString();
  } catch {
    return raw.toString('utf8');
  }
}

function connectTunnel(args, { onS2C = null, onStatus = null, onClose = null } = {}) {
  return new Promise((resolve, reject) => {
    const options = { host: args.server, port: args.port };
    if (!args.plain) {
      options.ca = loadCa(args.tlsCa);
      const serverName = args.tlsServerName || (net.isIP(args.server) ? undefined : args.server);
      if (serverName) options.servername = serverName;
      options.rejectUnauthorized = !args.tlsInsecure;
    }
    const socket = args.plain ? net.connect(options) : tls.connect(options);
    let buffer = '';
    let ready = false;
    let finished = false;
    const finish = (error) => {
      if (finished) return;
      finished = true;
      reject(error);
    };
    const timer = setTimeout(() => {
      if (!ready) {
        finish(new Error('timed out connecting to the local relay'));
        socket.destroy();
      }
    }, 15000);
    socket.once(args.plain ? 'connect' : 'secureConnect', () => {
      socket.write(`${JSON.stringify({ type: 'hello', token: args.token })}\n`);
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (!ready) {
          if (message?.type === 'welcome') {
            ready = true;
            clearTimeout(timer);
            resolve({
              socket,
              send: (payload) => {
                if (socket.destroyed) throw new Error('relay tunnel is closed');
                socket.write(`${JSON.stringify(payload)}\n`);
              },
            });
          } else if (message?.type === 'error') {
            clearTimeout(timer);
            finish(new Error(`relay rejected the tunnel: ${message.message || 'unknown'}`));
            socket.destroy();
          }
          continue;
        }
        if (message?.type === 's2c') {
          try { onS2C?.(message); } catch (error) {
            process.stderr.write(`[proxy] failed to handle a relay packet: ${error.message}\n`);
          }
        } else if (message?.type === 'status') {
          try { onStatus?.(message); } catch (error) {
            process.stderr.write(`[proxy] failed to handle relay status: ${error.message}\n`);
          }
        } else if (message?.type === 'error') {
          process.stderr.write(`[proxy] relay error: ${message.message || 'unknown'}\n`);
        }
      }
    });
    socket.on('error', (error) => {
      if (!ready) {
        clearTimeout(timer);
        finish(new Error(`tunnel connection failed: ${error.message}`));
      } else {
        process.stderr.write(`[proxy] tunnel error: ${error.message}\n`);
      }
    });
    socket.on('close', () => {
      if (!ready) {
        clearTimeout(timer);
        finish(new Error('relay closed the tunnel before authentication'));
      } else {
        process.stderr.write('[proxy] relay tunnel closed\n');
        try { onClose?.(); } catch { /* ignore */ }
      }
    });
  });
}

function encodeHelperFrame(packet, ifIdx, subIfIdx) {
  const header = Buffer.alloc(12);
  header.writeUInt32LE(packet.length, 0);
  header.writeUInt32LE(ifIdx, 4);
  header.writeUInt32LE(subIfIdx, 8);
  return Buffer.concat([header, packet]);
}

function spawnHelper(helper, filter) {
  const child = spawn(helper, ['--filter', filter, '--parent-pid', String(process.pid)], {
    cwd: path.dirname(helper),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let settled = false;
  let stderrTail = '';
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const fail = (error) => {
    if (settled) return;
    settled = true;
    rejectReady(error);
  };
  const errReader = readline.createInterface({ input: child.stderr });
  errReader.on('line', (line) => {
    stderrTail = `${stderrTail}\n${line}`.slice(-3000);
    process.stderr.write(`[proxy] ${line}\n`);
    if (!settled && /^\[windivert\] ready filter=/.test(line)) {
      settled = true;
      resolveReady(child);
    }
  });
  child.once('error', (error) => fail(new Error(`could not start the WinDivert helper: ${error.message}`)));
  child.once('exit', (code, signal) => {
    if (!settled) {
      fail(new Error(`WinDivert helper exited before it was ready code=${code}${signal ? ` signal=${signal}` : ''}${stderrTail ? ` ${stderrTail.trim()}` : ''}`));
    }
  });
  return { child, ready, errReader, rejectReady: fail };
}

async function queryProcessUdp({ processNames, processIds }) {
  const idsLiteral = processIds.length
    ? `@(${processIds.join(',')})`
    : '@()';
  const namesLiteral = processNames.length ? processNames.map(psQuote).join(',') : "''";
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$ids = ${idsLiteral}
if ($ids.Count -eq 0) {
  $ids = @(Get-Process -Name ${namesLiteral} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
}
$ports = @()
if ($ids.Count -gt 0) {
  $ports = @(Get-NetUDPEndpoint -ErrorAction SilentlyContinue |
    Where-Object { $ids -contains $_.OwningProcess } |
    Select-Object -ExpandProperty LocalPort)
}
[pscustomobject]@{ pids = @($ids); ports = @($ports | Sort-Object -Unique) } | ConvertTo-Json -Compress
`;
  try {
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script,
    ], { windowsHide: true, timeout: 8000, maxBuffer: 1024 * 1024 });
    const line = stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    if (!line) return { pids: [], ports: [] };
    const result = JSON.parse(line);
    return {
      pids: Array.isArray(result.pids) ? result.pids : (result.pids ? [result.pids] : []),
      ports: Array.isArray(result.ports) ? result.ports : (result.ports ? [result.ports] : []),
    };
  } catch (error) {
    throw new Error(`could not query the game process UDP sockets: ${error.stderr?.toString().trim() || error.message}`);
  }
}

// Keeps in step with UDP_BIND_PORT_DEFAULT in server/src/relay.js: the relay
// sends to the game server from a port in this range. A filter guarding on
// "destination port 5341" would capture those packets too and start a c2s
// feedback loop, so the relay's own source ports are excluded.
const RESERVED_SRC_PORT_FROM = 40000;
const RESERVED_SRC_PORT_TO = 40099;

function makeFilter(processPorts, destinationPorts) {
  const clauses = [];
  if (destinationPorts.length) {
    const dst = destinationPorts.map((port) => `udp.DstPort == ${port}`).join(' or ');
    clauses.push(`(${dst})`);
  }
  if (processPorts.length) {
    const src = processPorts.map((port) => `udp.SrcPort == ${port}`).join(' or ');
    clauses.push(`(${src})`);
  }
  if (!clauses.length) return '';
  const exclude = `(udp.SrcPort < ${RESERVED_SRC_PORT_FROM} or udp.SrcPort > ${RESERVED_SRC_PORT_TO})`;
  return `outbound and udp and ${exclude} and (${clauses.join(' or ')})`;
}

async function main(cliArgs = null) {
  const args = {
    server: null, port: 9443, token: process.env.PP_TUNNEL_TOKEN || null,
    processNames: ['PetitPlanet'], processIds: [], gamePorts: [], bootstrapPorts: [5341], udpPorts: [],
    refreshMs: 750, remoteStatusMs: 5000, helper: DEFAULT_HELPER,
    plain: false, tlsCa: null, tlsServerName: null, tlsInsecure: false,
    help: false,
  };
  if (cliArgs) {
    // In-process call (cli.js): options already built, skip argv parsing but
    // still fill the array/flag defaults that normaliseArgs expects.
    Object.assign(args, cliArgs);
    args.processNames = Array.isArray(args.processNames) ? args.processNames.slice() : ['PetitPlanet'];
    args.processIds = Array.isArray(args.processIds) ? args.processIds.slice() : [];
    args.gamePorts = Array.isArray(args.gamePorts) ? args.gamePorts.slice() : [];
    args.bootstrapPorts = Array.isArray(args.bootstrapPorts) ? args.bootstrapPorts.slice() : [5341];
    args.udpPorts = Array.isArray(args.udpPorts) ? args.udpPorts.slice() : [];
  } else {
    parseArgv(args, process.argv.slice(2));
  }
  normaliseArgs(args);
  if (args.help) { console.log(HELP); return; }
  return runProxy(args);
}

// Split out so cli.js can reuse the exact same parsing/validation.
function parseArgv(args, argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`missing value for ${arg}`);
      return argv[i];
    };
    if (arg === '--server') args.server = next();
    else if (arg === '--port') args.port = parsePort(next(), '--port');
    else if (arg === '--token') args.token = next();
    else if (arg === '--process') args.processNames.push(next().replace(/\.exe$/i, ''));
    else if (arg === '--process-id') args.processIds.push(Number(next()));
    else if (arg === '--game-port') args.gamePorts.push(parsePort(next(), '--game-port'));
    else if (arg === '--bootstrap-port') args.bootstrapPorts.push(parsePort(next(), '--bootstrap-port'));
    else if (arg === '--no-bootstrap') args.bootstrapPorts = [];
    else if (arg === '--udp-port') args.udpPorts.push(parsePort(next(), '--udp-port'));
    else if (arg === '--refresh-ms') args.refreshMs = Number(next());
    else if (arg === '--remote-status-ms') args.remoteStatusMs = Number(next());
    else if (arg === '--helper') args.helper = path.resolve(next());
    else if (arg === '--plain') args.plain = true;
    else if (arg === '--tls-ca') args.tlsCa = next();
    else if (arg === '--tls-server-name') args.tlsServerName = next();
    else if (arg === '--tls-insecure') args.tlsInsecure = true;
    else if (arg === '-h' || arg === '--help') args.help = true;
    else throw new Error(`unknown option: ${arg}`);
  }
}

function normaliseArgs(args) {
  if (args.help) return; // --help needs no validation
  if (!args.server) throw new Error('--server is required');
  if (!args.token) throw new Error('--token or PP_TUNNEL_TOKEN is required');
  if (!fs.existsSync(args.helper)) throw new Error(`WinDivert helper not found: ${args.helper}`);
  if (!Number.isFinite(args.refreshMs) || args.refreshMs < 100) throw new Error('--refresh-ms must be >= 100');
  if (!Number.isFinite(args.remoteStatusMs) || args.remoteStatusMs < 0) throw new Error('--remote-status-ms must be >= 0');
  if (args.processNames.some((name) => !/^[A-Za-z0-9_.-]+$/.test(name))) {
    throw new Error('--process only allows letters, digits, underscore, dot and hyphen');
  }
  if (args.processIds.some((id) => !Number.isInteger(id) || id <= 0)) {
    throw new Error('--process-id must be a positive integer');
  }
  args.processNames = [...new Set(args.processNames || [])];
  args.processIds = [...new Set(args.processIds || [])];
  args.gamePorts = [...new Set(args.gamePorts || [])];
  args.bootstrapPorts = [...new Set(args.bootstrapPorts || [])];
  args.udpPorts = [...new Set(args.udpPorts || [])];
}

async function runProxy(args) {
  // Defensive: callers (cli.js) may pass a partial options object. Never assume
  // the array fields exist - a missing gamePorts crashed startup with
  // "args.gamePorts is not iterable" before the proxy even started.
  if (!Array.isArray(args.processNames) || !args.processNames.length) args.processNames = ['PetitPlanet'];
  if (!Array.isArray(args.processIds)) args.processIds = [];
  if (!Array.isArray(args.gamePorts)) args.gamePorts = [];
  if (!Array.isArray(args.bootstrapPorts)) args.bootstrapPorts = [5341];
  if (!Array.isArray(args.udpPorts)) args.udpPorts = [];
  if (!Number.isFinite(Number(args.port))) args.port = 9443;
  if (!Number.isFinite(Number(args.refreshMs))) args.refreshMs = 750;
  if (!Number.isFinite(Number(args.remoteStatusMs))) args.remoteStatusMs = 5000;
  if (!args.helper) args.helper = DEFAULT_HELPER;
  if (typeof args.quietStatus !== 'boolean') args.quietStatus = false;
  if (!args.keyRvas || typeof args.keyRvas !== 'object') args.keyRvas = null;
  let tunnel = null;
  let keyPollAt = 0;
  let lastKeySig = '';
  let lastKeyFailures = 0;
  const KEY_STABLE_POLL_MS = 20000;
  const KEY_RETRY_POLL_MS = 2000;
  const keyReader = new KeyReaderService({
    processName: args.processNames[0],
    keyRvas: args.keyRvas || null,
  });

  // The game XORs every logical message with a 4096-byte table it generates
  // randomly at each launch. The client runs elevated, so it reads that table
  // straight from the game process through a resident PowerShell helper (the
  // C# reader is compiled once) and hands it to the relay for packet decoding.
  const pumpGameKey = async (force = false) => {
    if (closed) return;
    const minGap = lastKeySig ? KEY_STABLE_POLL_MS : KEY_RETRY_POLL_MS;
    if (!force && Date.now() - keyPollAt < minGap) return;
    keyPollAt = Date.now();
    try {
      const pid = portQuery.pids && portQuery.pids.length ? portQuery.pids[0] : null;
      const info = await keyReader.readKey(pid);
      if (!info || !info.key1) { lastKeySig = ''; return; }
      const sig = info.pid + ':' + info.flag + ':' + info.key1.length + ':' + info.key1.slice(0, 24);
      if (sig === lastKeySig) return;
      if (!tunnel) return;
      lastKeySig = sig;
      tunnel.send({ type: 'key', key: info.key1, key2: info.key2 || '', flag: info.flag });
      console.log('[proxy] sent the packet key table (pid=' + info.pid + ' flag=' + info.flag + ' ' + Buffer.from(info.key1, 'base64').length + 'B)');
    } catch {
      /* game not running yet, or helper failed: retry on next poll */
    }
  };
  let helper = null;
  let helperReady = false;
  let helperFilter = '';
  let helperIsBootstrap = false;
  let helperPacketCount = 0;
let helperStartedAt = 0;
// How long to wait for login traffic on the bootstrap port before falling back
// to the ports the game already has open.
const BOOTSTRAP_GRACE_MS = 6000;
  let helperGeneration = 0;
  let helperErrReader = null;
  let currentPortsKey = '';
  let statusTimer = null;
  let closed = false;
  const destinationPorts = [...new Set([...args.bootstrapPorts, ...args.gamePorts])];
  const bootstrapFilter = makeFilter([], destinationPorts);
  let flowMeta = new Map();
  const portQuery = { pids: [], ports: [] };

  const stopHelper = () => {
    helperGeneration += 1;
    helperReady = false;
    helperStartedAt = 0;
    helperFilter = '';
    helperIsBootstrap = false;
    helperPacketCount = 0;
    currentPortsKey = '';
    try { helperErrReader?.close(); } catch { /* ignore */ }
    try { helper?.stdin?.end(); } catch { /* ignore */ }
    try { helper?.kill(); } catch { /* ignore */ }
    helper = null;
    helperErrReader = null;
  };

  const cleanup = (exitCode = 0) => {
    if (closed) return;
    closed = true;
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = null;
    stopHelper();
    try { keyReader.close(); } catch { /* ignore */ }
    try { tunnel?.socket?.destroy(); } catch { /* ignore */ }
    if (exitCode) process.exitCode = exitCode;
  };

  let reconnecting = false;
  let onS2CHandler = null;
  let onStatusHandler = null;
  const scheduleReconnect = () => {
    if (closed || reconnecting) return;
    reconnecting = true;
    tunnel = null;
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = null;
    process.stderr.write('[proxy] relay disconnected, reconnecting in 1s...' + '\n');
    const tryConnect = async () => {
      if (closed) return;
      try {
        lastKeySig = '';
        tunnel = await connectTunnel(args, {
          onS2C: (m) => onS2CHandler?.(m),
          onStatus: (m) => onStatusHandler?.(m),
          onClose: onTunnelClosed,
        });
        reconnecting = false;
        console.log(`[proxy] tunnel reconnected ${args.server}:${args.port}`);
        if (args.remoteStatusMs > 0) {
          const askStatus = () => {
            if (closed || !tunnel) return;
            try { tunnel.send({ type: 'status' }); } catch { /* ignore */ }
            statusTimer = setTimeout(askStatus, args.remoteStatusMs);
          };
          askStatus();
        }
      } catch (error) {
        process.stderr.write('[proxy] reconnect failed: ' + (error && error.message ? error.message : String(error)) + '\n');
        if (!closed) setTimeout(tryConnect, 1000);
      }
    };
    setTimeout(tryConnect, 300);
  };
  const onTunnelClosed = () => {
    if (!closed) scheduleReconnect();
  };

  const handleOutbound = (packet, ifIdx, subIfIdx) => {
    const parsed = parseIpPacket(packet);
    if (!parsed || parsed.dport < 1) return;
    helperPacketCount += 1;
    if (helperPacketCount <= 3) {
      console.log(`[proxy] captured UDP ${parsed.src}:${parsed.sport} -> ${parsed.dst}:${parsed.dport} (${parsed.payload.length}B)`);
    }
    const key = `${parsed.src}|${parsed.sport}|${parsed.dst}|${parsed.dport}`;
    flowMeta.set(key, { ifIdx, subIfIdx, at: Date.now() });
    if (flowMeta.size > 4096) {
      const cutoff = Date.now() - 300000;
      for (const [flowKey, meta] of flowMeta) {
        if (meta.at < cutoff) flowMeta.delete(flowKey);
      }
    }
    try {
      if (!tunnel) return;
      tunnel.send({
        type: 'c2s',
        src: parsed.src,
        sport: parsed.sport,
        dst: parsed.dst,
        dport: parsed.dport,
        data: parsed.payload.toString('base64'),
      });
    } catch (error) {
      process.stderr.write(`[proxy] forward failed: ${error.message}\n`);
    }
  };

  const startHelper = async (filter) => {
    const generation = ++helperGeneration;
    helperFilter = filter;
    helperIsBootstrap = filter === bootstrapFilter;
    helperPacketCount = 0;
    helperStartedAt = Date.now();
    const started = spawnHelper(args.helper, filter);
    helper = started.child;
    helperErrReader = started.errReader;
    helper.once('exit', () => {
      if (closed || generation !== helperGeneration) return;
      if (helperReady) {
        process.stderr.write('[proxy] WinDivert helper exited\n');
        helperReady = false;
        helper = null;
        helperErrReader = null;
        helperFilter = '';
        helperIsBootstrap = false;
        helperPacketCount = 0;
      }
    });
    const child = helper;
    let pending = Buffer.alloc(0);
    const frameDecoder = (chunk) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
      while (pending.length >= 12) {
        const length = pending.readUInt32LE(0);
        if (length === 0) {
          pending = pending.subarray(12);
          continue;
        }
        if (length > 65535) throw new Error(`WinDivert frame too large: ${length}`);
        if (pending.length < 12 + length) break;
        const ifIdx = pending.readUInt32LE(4);
        const subIfIdx = pending.readUInt32LE(8);
        const packet = Buffer.from(pending.subarray(12, 12 + length));
        pending = pending.subarray(12 + length);
        if (generation !== helperGeneration || closed) continue;
        handleOutbound(packet, ifIdx, subIfIdx);
      }
    };
    child.stdout.on('data', (chunk) => {
      try { frameDecoder(chunk); } catch (error) {
        process.stderr.write(`[proxy] reading WinDivert failed: ${error.message}\n`);
        stopHelper();
        exitWithFailure(error);
      }
    });
    await Promise.race([
      started.ready,
      new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for the WinDivert helper')), 15000)),
    ]);
    if (closed || generation !== helperGeneration) return;
    helperReady = true;
    console.log(`[proxy] WinDivert enabled: ${filter}`);
  };

  let exitFailure = null;
  function exitWithFailure(error) {
    if (exitFailure) return;
    exitFailure = error;
    cleanup(1);
  }

  const poll = async () => {
    if (closed) return;
    pumpGameKey();
    try {
      let ports;
      if (args.udpPorts.length) {
        ports = args.udpPorts;
      } else {
        const found = await queryProcessUdp({
          processNames: args.processNames,
          processIds: args.processIds,
        });
        portQuery.pids = found.pids;
        portQuery.ports = found.ports;
        ports = found.ports.filter((port) => Number.isInteger(Number(port))).map(Number);
      }
      ports = [...new Set(ports)].sort((a, b) => a - b);
      if (!ports.length) {
        if (bootstrapFilter) {
          if (helperReady && helperFilter === bootstrapFilter) return;
          if (helper) stopHelper();
          console.log(`[proxy] waiting for the game process, using the destination-port guard ${bootstrapFilter}`);
          await startHelper(bootstrapFilter);
        } else if (helper) {
          stopHelper();
        }
        return;
      }
      // Stay on the guard filter until it has captured at least one packet so a
      // brand-new socket's first packet is not missed during the switch. Never
      // stay forever though: a restart while the game is already logged in
      // never sees port 5341 traffic again, which used to leave the proxy stuck
      // on the guard filter, capturing nothing.
      if (helperIsBootstrap && helperPacketCount === 0) {
        const waited = Date.now() - (helperStartedAt || Date.now());
        if (waited < BOOTSTRAP_GRACE_MS) return;
        console.log(`[proxy] no bootstrap traffic after ${Math.round(waited / 1000)}s - switching to the game's real ports`);
        stopHelper();
      }
      const filter = makeFilter(ports, destinationPorts);
      if (filter === helperFilter && helperReady) return;
      if (helper) stopHelper();
      console.log(`[proxy] game UDP ports ${ports.join(',')} found, switching WinDivert to: ${filter}`);
      await startHelper(filter);
    } catch (error) {
      process.stderr.write(`[proxy] poll failed: ${error.message}\n`);
    }
  };

  let pollTimer = null;
  try {
    const handleIncoming = (message) => {
      if (!helper || !helperReady) return;
      try {
        const payload = Buffer.from(message.data || '', 'base64');
        if (!payload.length || !message.src || !message.dst) return;
        const key = `${message.dst}|${message.dport}|${message.src}|${message.sport}`;
        const meta = flowMeta.get(key);
        if (!meta) {
          process.stderr.write(`[proxy] no interface info for flow ${key}, dropping the reply packet\n`);
          return;
        }
        const packet = buildIpPacket({
          src: message.src, dst: message.dst, sport: message.sport, dport: message.dport, payload,
        });
        helper.stdin.write(encodeHelperFrame(packet, meta.ifIdx, meta.subIfIdx));
      } catch (error) {
        process.stderr.write(`[proxy] reinject failed: ${error.message}\n`);
      }
    };
    const handleStatus = (message) => {
      const failures = Number(message.keyFailures) || 0;
      if (message.keyReady === false && failures >= 3 && failures > lastKeyFailures) {
        lastKeyFailures = failures;
        lastKeySig = '';
        keyPollAt = 0;
      }
      if (args.quietStatus) return;
      const unhandled = message.unhandledCommands || {};
      const unhandledText = Object.entries(unhandled)
        .sort((a, b) => b[1] - a[1]).slice(0, 8)
        .map(([cmd, count]) => cmd + ':' + count).join(',');
      const commands = message.commands || {};
      console.log('[remote] gameFrames=' + (message.gameFrames ?? '?') + ' kcpPackets=' + (message.kcpPackets ?? '?') + ' kcpMessages=' + (message.kcpMessages ?? '?') + ' pending=' + (message.kcpPending ?? '?') + ' resyncs=' + (message.kcpResyncs ?? '?') + ' ackSkips=' + (message.kcpAckSkips ?? '?') + ' flows=' + (message.flows ?? '?') + ' keyReady=' + (message.keyReady === true ? 'yes' : 'no') + ' phase2=' + (message.phase2Ready === true ? 'yes' : 'no') + ' scene=' + (message.sceneId ?? 'null') + ' cmd5001=' + (commands['5001'] ?? 0) + ' cmd5010=' + (commands['5010'] ?? 0) + ' decodeErr=' + (message.decodeErrors ?? '?') + ' creatures=' + (message.creatures ?? '?') + ' resets=' + (message.sceneResets ?? '?') + ' opaque=' + (message.opaqueSync ?? '?') + ' stamina=' + (message.staminaPoints ?? '?') + '/' + (message.staminaLimit ?? '?') + '(' + (message.staminaSource ?? '?') + ')' + (unhandledText ? ' unhandled=' + unhandledText : ''));
    };
    onS2CHandler = handleIncoming;
    onStatusHandler = handleStatus;
    lastKeySig = '';
    tunnel = await connectTunnel(args, {
      onS2C: handleIncoming,
      onStatus: handleStatus,
      onClose: onTunnelClosed,
    });
    console.log(`[proxy] tunnel connected ${args.server}:${args.port}, intercepting game UDP by process`);
    if (args.remoteStatusMs > 0) {
      const askStatus = () => {
        if (closed) return;
        try { tunnel.send({ type: 'status' }); } catch { /* ignore */ }
        statusTimer = setTimeout(askStatus, args.remoteStatusMs);
      };
      askStatus();
    }
    const loop = async () => {
      await poll();
      if (!closed) pollTimer = setTimeout(loop, args.refreshMs);
    };
    await loop();
  } catch (error) {
    console.error(`error: ${error.message}`);
    cleanup(1);
  }

  return { stop: () => cleanup(0), get tunnel() { return tunnel; }, refreshKey: () => pumpGameKey(true) };
}


if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((error) => {
    console.error(`error: ${error.message}`);
    process.exitCode = 1;
  });
}

export { main, runProxy };
