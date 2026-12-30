import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import dgram from 'node:dgram';
import { createRelay } from '../server/src/relay.js';

const CMD_PUSH = 0x51;
const CMD_ACK = 0x52;
const HDR = 32;
const CONV = 0x11223344;
const TOKEN = 0x55667788;

function seg(opts = {}) {
  const cmd = opts.cmd ?? CMD_PUSH;
  const sn = opts.sn ?? 0;
  const una = opts.una ?? 0;
  const frg = opts.frg ?? 0;
  const conv = opts.conv ?? CONV;
  const token = opts.token ?? TOKEN;
  const data = opts.data ?? Buffer.alloc(0);
  const b = Buffer.alloc(HDR + data.length);
  b.writeUInt32LE(conv >>> 0, 0);
  b.writeUInt32LE(token >>> 0, 4);
  b[8] = cmd;
  b[9] = frg;
  b.writeUInt16LE(128, 10);
  b.writeUInt32LE(1000, 12);
  b.writeUInt32LE(sn >>> 0, 16);
  b.writeUInt32LE(una >>> 0, 20);
  b.writeUInt32LE(data.length, 24);
  b.writeUInt32LE(0, 28);
  data.copy(b, HDR);
  return b;
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 2000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fn()) return;
    await delay(10);
  }
  throw new Error('waitFor timeout');
}

async function findFreeUdpPort() {
  const canBind = (addr, p) => new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    s.once('error', () => { try { s.close(); } catch { /* ignore */ } resolve(false); });
    s.bind(p, addr, () => { s.close(() => resolve(true)); });
  });
  for (let p = 40000; p <= 40098; p += 1) {
    if (await canBind('127.0.0.1', p) && await canBind('0.0.0.0', p)) return p;
  }
  throw new Error('no free udp port in 40000-40098');
}

function connectTunnel(port, token) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let buf = '';
    const lines = [];
    const waiters = [];
    const push = (obj) => { if (waiters.length) waiters.shift()(obj); else lines.push(obj); };
    sock.on('data', (c) => {
      buf += c.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const l = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (l) push(JSON.parse(l));
      }
    });
    sock.on('error', () => { /* handled per test */ });
    const api = {
      sock,
      send: (obj) => sock.write(JSON.stringify(obj) + '\n'),
      next: (timeout = 2000) => new Promise((res, rej) => {
        if (lines.length) { res(lines.shift()); return; }
        const timer = setTimeout(() => rej(new Error('timeout waiting tunnel line')), timeout);
        waiters.push((o) => { clearTimeout(timer); res(o); });
      }),
      close: () => sock.destroy(),
    };
    sock.once('error', reject);
    sock.on('connect', () => { api.send({ type: 'hello', token }); resolve(api); });
  });
}

test('relay: rejects bad token and enforces per-connection auth', async () => {
  const base = await findFreeUdpPort();
  const relay = createRelay({ host: '127.0.0.1', port: 0, token: 'secret', plain: true, decoder: false, udpBindPort: base });
  const info = await relay.start();
  const port = info.server.address().port;
  try {
    const bad = await connectTunnel(port, 'wrong');
    const err = await bad.next();
    assert.equal(err.type, 'error');
    assert.match(err.message, /invalid token/);
    bad.close();
    const a = await connectTunnel(port, 'secret');
    const welcome = await a.next();
    assert.equal(welcome.type, 'welcome');
    assert.ok(welcome.udpEgressPort >= 40000 && welcome.udpEgressPort <= 40099, 'egress=' + welcome.udpEgressPort);
    const b = net.connect(port, '127.0.0.1');
    await new Promise((res, rej) => { b.once('connect', res); b.once('error', rej); });
    const lineP = new Promise((res) => { b.once('data', (c) => res(c.toString('utf8'))); });
    b.write(JSON.stringify({ type: 'c2s', src: '127.0.0.1', sport: 1, dst: '127.0.0.1', dport: 2, data: Buffer.from('x').toString('base64') }) + '\n');
    const firstLine = await lineP;
    const parsed = JSON.parse(firstLine.split('\n')[0]);
    assert.equal(parsed.type, 'error');
    assert.match(parsed.message, /expected hello/);
    b.destroy();
    a.send({ type: 'status' });
    const st = await a.next();
    assert.equal(st.type, 'status');
    assert.equal(st.udpEgressPort, welcome.udpEgressPort);
    a.close();
  } finally {
    relay.stop();
    await delay(60);
  }
});

test('relay: scans 40000-40099 when preferred egress UDP port is busy', async () => {
  const held = await findFreeUdpPort();
  const blocker = dgram.createSocket('udp4');
  await new Promise((res, rej) => { blocker.once('error', rej); blocker.bind(held, '0.0.0.0', res); });
  const relay = createRelay({ host: '127.0.0.1', port: 0, token: 't', plain: true, decoder: false, udpBindPort: held });
  try {
    const info = await relay.start();
    const c = await connectTunnel(info.server.address().port, 't');
    const w = await c.next();
    assert.equal(w.type, 'welcome');
    assert.ok(w.udpEgressPort > held && w.udpEgressPort <= 40099, 'egress=' + w.udpEgressPort + ' held=' + held);
    assert.notEqual(w.udpEgressPort, held);
    c.close();
  } finally {
    relay.stop();
    blocker.close();
    await delay(60);
  }
});

test('relay: rewrites sn, fragments large injections, drops injected ACKs and mismatched conv', async () => {
  const fakeServer = dgram.createSocket('udp4');
  const received = [];
  fakeServer.on('message', (msg) => received.push(msg));
  await new Promise((res, rej) => { fakeServer.once('error', rej); fakeServer.bind(0, '127.0.0.1', res); });
  const serverPort = fakeServer.address().port;
  const base = await findFreeUdpPort();
  const relay = createRelay({ host: '127.0.0.1', port: 0, token: 't', plain: true, decoder: false, udpBindPort: base, flowIdleMs: 60000 });
  let c = null;
  try {
    const info = await relay.start();
    const tcpPort = info.server.address().port;
    const egress = info.udpEgressPort;
    c = await connectTunnel(tcpPort, 't');
    await c.next();
    const sendC2s = (buf) => c.send({ type: 'c2s', src: '127.0.0.1', sport: 5555, dst: '127.0.0.1', dport: serverPort, data: buf.toString('base64') });
    sendC2s(seg({ sn: 1000, una: 0, data: Buffer.from('hello') }));
    await waitFor(() => received.length >= 1);
    let r = received.shift();
    assert.equal(r.readUInt32LE(16), 1000);
    assert.equal(r.subarray(HDR).toString(), 'hello');
    relay.inject(Buffer.from('INJ'));
    await waitFor(() => received.length >= 1);
    r = received.shift();
    assert.equal(r.readUInt32LE(16), 1001);
    assert.equal(r[9], 0);
    assert.equal(r.subarray(HDR).toString(), 'INJ');
    sendC2s(seg({ sn: 1001, una: 0, data: Buffer.from('world') }));
    await waitFor(() => received.length >= 1);
    r = received.shift();
    assert.equal(r.readUInt32LE(16), 1002);
    assert.equal(r.subarray(HDR).toString(), 'world');
    const big = Buffer.alloc(3000, 0x41);
    relay.inject(big);
    await waitFor(() => received.length >= 3);
    const frags = [received.shift(), received.shift(), received.shift()];
    assert.deepEqual(frags.map((f) => f.readUInt32LE(16)), [1003, 1004, 1005]);
    assert.deepEqual(frags.map((f) => f[9]), [2, 1, 0]);
    assert.deepEqual(frags.map((f) => f.length - HDR), [1200, 1200, 600]);
    assert.equal(Buffer.concat(frags.map((f) => f.subarray(HDR))).equals(big), true);
    sendC2s(seg({ sn: 1002, una: 0, data: Buffer.from('after') }));
    await waitFor(() => received.length >= 1);
    r = received.shift();
    assert.equal(r.readUInt32LE(16), 1006);
    assert.equal(r.subarray(HDR).toString(), 'after');
    fakeServer.send(seg({ cmd: CMD_ACK, sn: 1006, una: 1007, conv: 0x99999999 }), egress, '127.0.0.1');
    await delay(80);
    fakeServer.send(seg({ cmd: CMD_ACK, sn: 1003, una: 1007 }), egress, '127.0.0.1');
    await delay(80);
    fakeServer.send(seg({ cmd: CMD_ACK, sn: 1006, una: 1007 }), egress, '127.0.0.1');
    const s2c = await c.next(2000);
    assert.equal(s2c.type, 's2c');
    const out = Buffer.from(s2c.data, 'base64');
    assert.equal(out[8], CMD_ACK);
    assert.equal(out.readUInt32LE(16), 1002);
    assert.equal(out.readUInt32LE(20), 1003);
    c.send({ type: 'status' });
    const st = await c.next();
    assert.equal(st.type, 'status');
    assert.ok(st.unmatchedReplies >= 1, 'unmatched=' + st.unmatchedReplies);
    assert.equal(st.udpEgressPort, egress);
    assert.ok(st.rewriter && st.rewriter.injectedAllocated >= 4, 'rewriter=' + JSON.stringify(st.rewriter));
    assert.equal(st.s2cDropped >= 1, true);
  } finally {
    if (c) c.close();
    relay.stop();
    fakeServer.close();
    await delay(60);
  }
});

test('relay: forwards the 20-byte handshake reply (ctrl) and still drops mismatched KCP conv', async () => {
  const fakeServer = dgram.createSocket('udp4');
  const received = [];
  fakeServer.on('message', (msg, rinfo) => received.push({ msg, rinfo }));
  await new Promise((res, rej) => { fakeServer.once('error', rej); fakeServer.bind(0, '127.0.0.1', res); });
  const serverPort = fakeServer.address().port;
  const base = await findFreeUdpPort();
  const relay = createRelay({ host: '127.0.0.1', port: 0, token: 't', plain: true, decoder: false, udpBindPort: base, flowIdleMs: 60000 });
  let c = null;
  try {
    const info = await relay.start();
    const egress = info.udpEgressPort;
    c = await connectTunnel(info.server.address().port, 't');
    await c.next();
    const hello = Buffer.from('000000ff0000000000000000499602d2ffffffff', 'hex');
    const reply = Buffer.from('000001450002f483ea4c2d84499602d214514545', 'hex');
    const sendC2s = (buf) => c.send({ type: 'c2s', src: '127.0.0.1', sport: 5555, dst: '127.0.0.1', dport: serverPort, data: buf.toString('base64') });
    sendC2s(hello);
    await waitFor(() => received.length >= 1);
    const got = received.shift();
    assert.equal(got.msg.length, 20);
    assert.equal(got.msg.equals(hello), true);
    // server handshake reply: token/conv bytes differ from the hello, must still be routed
    fakeServer.send(reply, egress, '127.0.0.1');
    const s2c = await c.next(2000);
    assert.equal(s2c.type, 's2c');
    assert.equal(Buffer.from(s2c.data, 'base64').equals(reply), true);
    // KCP data updates the flow conv/token, mismatched KCP is still dropped
    sendC2s(seg({ sn: 0, una: 0, data: Buffer.from('ping') }));
    await waitFor(() => received.length >= 1);
    received.shift();
    fakeServer.send(seg({ cmd: CMD_ACK, sn: 0, una: 1, conv: 0x77777777, token: 0x88888888 }), egress, '127.0.0.1');
    await delay(80);
    fakeServer.send(seg({ cmd: CMD_ACK, sn: 0, una: 1 }), egress, '127.0.0.1');
    const ack = await c.next(2000);
    assert.equal(ack.type, 's2c');
    assert.equal(Buffer.from(ack.data, 'base64')[8], CMD_ACK);
  } finally {
    if (c) c.close();
    relay.stop();
    fakeServer.close();
    await delay(60);
  }
});
