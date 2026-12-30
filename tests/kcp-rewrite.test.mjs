import test from 'node:test';
import assert from 'node:assert/strict';
import { KcpSnRewriter } from '../server/src/kcp-rewrite.js';
import { KcpStream, SEG_HEADER_SIZE, CMD_PUSH, CMD_ACK } from '../server/src/kcp.js';
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const CONV = 0x12345678;
const TOKEN = 0x9abcdef0;
function segWire({ cmd = CMD_PUSH, sn = 0, una = 0, frg = 0, data = Buffer.alloc(0) }) {
  const b = Buffer.alloc(SEG_HEADER_SIZE + data.length);
  b.writeUInt32LE(CONV, 0);
  b.writeUInt32LE(TOKEN, 4);
  b[8] = cmd;
  b[9] = frg;
  b.writeUInt16LE(100, 10);
  b.writeUInt32LE(1234, 12);
  b.writeUInt32LE(sn >>> 0, 16);
  b.writeUInt32LE(una >>> 0, 20);
  b.writeUInt32LE(data.length, 24);
  data.copy(b, SEG_HEADER_SIZE);
  return b;
}
function concatSegs(list) { return Buffer.concat(list); }
class SimClient {
  constructor(baseSn) {
    this.sndUna = baseSn;
    this.sndNxt = baseSn;
    this.queuedSegs = [];
    this.sentFrames = [];
    this.everSentSn = new Set();
    this.unaOutOfRange = 0;
    this.acksForUnsent = 0;
    this.ackRegressionCount = 0;
    this.lastIncomingUna = baseSn;
  }
  enqueueMessage(bytes, fragment = false) {
    this.sentFrames.push(Buffer.from(bytes).toString("hex"));
    if (fragment) {
      const mid = Math.max(1, Math.floor(bytes.length / 2));
      const snA = this.sndNxt++;
      const snB = this.sndNxt++;
      this.queuedSegs.push({ sn: snA, frg: 1, payload: bytes.subarray(0, mid), acked: false });
      this.queuedSegs.push({ sn: snB, frg: 0, payload: bytes.subarray(mid), acked: false, msgEnd: true });
    } else {
      const sn = this.sndNxt++;
      this.queuedSegs.push({ sn, frg: 0, payload: bytes, acked: false, msgEnd: true });
    }
  }
  buildDatagrams(rand, maxSegPerPacket = 2, isDrain = false) {
    const windowLimit = this.sndUna + 512;
    const pending = this.queuedSegs.filter((s) => !s.acked && s.sn < windowLimit).sort((x, y) => x.sn - y.sn);
    const retrans = pending.filter((s) => this.everSentSn.has(s.sn));
    let chosen = [];
    if (isDrain) {
      chosen = pending.slice(0, Math.min(pending.length, maxSegPerPacket));
    } else {
      const frontier = pending.filter((s) => !this.everSentSn.has(s.sn));
      const newCount = Math.min(frontier.length, maxSegPerPacket);
      for (let i = 0; i < newCount; i += 1) chosen.push(frontier[i]);
      if (retrans.length && rand() < 0.3) {
        const old = retrans[Math.floor(rand() * retrans.length)];
        chosen.splice(Math.floor(rand() * (chosen.length + 1)), 0, old);
      }
    }
    const out = [];
    for (let i = 0; i < chosen.length; i += maxSegPerPacket) {
      const slice = chosen.slice(i, i + maxSegPerPacket);
      const segBufs = slice.map((s) => {
        this.everSentSn.add(s.sn);
        return segWire({ cmd: CMD_PUSH, sn: s.sn, frg: s.frg, una: 50, data: s.payload });
      });
      out.push(concatSegs(segBufs));
    }
    return out;
  }
  onServerDatagram(buf) {
    if (!buf || !buf.length) return;
    let pos = 0;
    while (pos + SEG_HEADER_SIZE <= buf.length) {
      const cmd = buf[pos + 8];
      const sn = buf.readUInt32LE(pos + 16);
      const una = buf.readUInt32LE(pos + 20);
      const len = buf.readUInt32LE(pos + 24);
      if (cmd === CMD_ACK && !this.everSentSn.has(sn)) { this.acksForUnsent += 1; this.firstBad = { sn, cliSn: sn, una, sndUna: this.sndUna, sndNxt: this.sndNxt, everMin: Math.min(...this.everSentSn), everMax: Math.max(...this.everSentSn) }; }
      if (cmd === CMD_ACK || cmd === CMD_PUSH) {
        if (una < this.lastIncomingUna) this.ackRegressionCount += 1;
        this.lastIncomingUna = una;
        if (cmd === CMD_ACK || cmd === CMD_PUSH) { if (una < this.sndUna || una > this.sndNxt) { this.unaOutOfRange += 1; if (!this.firstUnaBad) this.firstUnaBad = { cmd, una, sndUna: this.sndUna, sndNxt: this.sndNxt, sn }; } }
        if (una > this.sndUna) this.sndUna = una;
      }
      pos += SEG_HEADER_SIZE + len;
    }
    for (const s of this.queuedSegs) if (s.sn < this.sndUna) s.acked = true;
  }
  unackedCount() { return this.queuedSegs.filter((s) => !s.acked).length; }
}
class SimServer {
  constructor(baseSn = null) {
    this.stream = new KcpStream('server-side');
    this.stream.nextSn = baseSn;
    this.recvSnSet = new Set();
    this.rcvNxt = null;
    this.ackBacklog = [];
  }
  receive(wire) {
    const msgs = this.stream.feed(wire, null);
    let pos = 0;
    while (pos + SEG_HEADER_SIZE <= wire.length) {
      const cmd = wire[pos + 8];
      const sn = wire.readUInt32LE(pos + 16);
      const len = wire.readUInt32LE(pos + 24);
      if (cmd === CMD_PUSH) {
        if (this.rcvNxt === null) this.rcvNxt = sn;
        this.recvSnSet.add(sn);
        const a = segWire({ cmd: CMD_ACK, sn, una: 0 });
        this.ackBacklog.push(a);
        while (this.recvSnSet.has(this.rcvNxt)) this.rcvNxt += 1;
      }
      pos += SEG_HEADER_SIZE + len;
    }
    let ackWire = null;
    if (this.ackBacklog.length) {
      const batch = this.ackBacklog.splice(0, 16);
      ackWire = Buffer.concat(batch.map((b) => {
        const c = Buffer.from(b);
        c.writeUInt32LE(this.rcvNxt >>> 0, 20);
        return c;
      }));
    }
    return { messages: msgs, ackWire };
  }
}
test('KCP rewrite: basic injection interleaving preserves exact stream via real KcpStream', () => {
  const rw = new KcpSnRewriter({ windowKeep: 256 });
  const srv = new SimServer();
  const delivered = [];
  let cliSn = 10;
  const sendClient = (bytes) => {
    const seg = segWire({ sn: cliSn++, data: bytes });
    const mapped = rw.rewriteClient(seg);
    const res = srv.receive(mapped);
    delivered.push(...res.messages.map((m) => m.toString('utf8')));
    return res;
  };
  const sendInject = (bytes) => {
    const sn = rw.allocateInjectSn();
    const wire = segWire({ sn, data: bytes });
    const res = srv.receive(wire);
    delivered.push(...res.messages.map((m) => m.toString('utf8')));
    return res;
  };
  sendClient(Buffer.from('c0'));
  sendInject(Buffer.from('injA'));
  sendClient(Buffer.from('c1'));
  sendInject(Buffer.from('injB'));
  sendClient(Buffer.from('c2'));
  assert.deepEqual(delivered, ['c0', 'injA', 'c1', 'injB', 'c2']);
});
test('KCP rewrite: randomized interleave, retransmit, drop, fragmentation, s2c reorder', () => {
  for (const seed of [1, 7, 42, 1337, 99991]) {
    const rand = prng(seed);
    const rw = new KcpSnRewriter({ windowKeep: 256 });
    const client = new SimClient(1000);
    const srv = new SimServer(1000);
    const s2cQueue = [];
    const deliveredHex = [];
    const injQueue = []; const injSentLog = [];
    const expectedServerDelivery = [];
    for (let round = 0; round < 400; round += 1) {
      const newFrames = Math.floor(rand() * 3);
      for (let f = 0; f < newFrames; f += 1) {
        const size = rand() < 0.2 ? 1500 + Math.floor(rand() * 1500) : 20 + Math.floor(rand() * 80);
        const tag = 'CM:' + seed + ':' + round + ':' + f + ':';
        const label = Buffer.concat([Buffer.from(tag), Buffer.alloc(size, 65 + ((round + f) % 20))]);
        client.enqueueMessage(label, size > 1000);
      }
      // Client datagrams -> send through rewriter; record server arrival order of complete client messages.
      const clientDgrams = client.buildDatagrams(rand, 3);
      const transit = [];
      for (const d of clientDgrams) {
        if (rand() < 0.08) continue;
        if (rand() < 0.2 && transit.length) transit.splice(Math.floor(rand() * (transit.length + 1)), 0, d);
        else transit.push(d);
      }
      for (const d of transit) {
        const mapped = rw.rewriteClient(d);
        if (!mapped || !mapped.length) continue;
        const res = srv.receive(mapped);
        if (res.ackWire) s2cQueue.push(res.ackWire);
        for (const m of res.messages) deliveredHex.push(m.toString('hex'));
      }
      const injCount = Math.floor(rand() * 4);
      for (let i = 0; i < injCount; i += 1) { injQueue.push(Buffer.from('INJ:' + seed + ':' + round + ':' + i + ':' + 'z'.repeat(40))); }
      while (injQueue.length && rw.baseClientSn !== null && !rw.hasOpenFragmentGroup()) {
        const f = injQueue.shift(); injSentLog.push(f.toString('hex'));
        const sn = rw.allocateInjectSn();
        const res = srv.receive(segWire({ sn, data: f }));
        if (res.ackWire) s2cQueue.push(res.ackWire);
        for (const m of res.messages) { deliveredHex.push(m.toString('hex')); expectedServerDelivery.push(m.toString('hex')); }
      }
      // Server sends spontaneous PUSH sometimes to test una rewrite on s2c PUSH
      if (rand() < 0.25) {
        const srvPush = segWire({ cmd: CMD_PUSH, sn: 500000 + round, una: srv.rcvNxt === null ? 1000 : srv.rcvNxt, data: Buffer.from('srv') });
        s2cQueue.push(srvPush);
      }
      if (s2cQueue.length) {
        const deliverN = Math.min(s2cQueue.length, 1 + Math.floor(rand() * 6));
        for (let k = 0; k < deliverN; k += 1) {
          const idx = Math.floor(rand() * s2cQueue.length);
          const raw = s2cQueue[idx];
          s2cQueue.splice(idx, 1);
          client.onServerDatagram(rw.rewriteServer(raw) || Buffer.alloc(0));
        }
      }
    }
    while (injQueue.length && rw.baseClientSn !== null && !rw.hasOpenFragmentGroup()) { const f = injQueue.shift(); injSentLog.push(f.toString('hex')); const sn = rw.allocateInjectSn(); const res = srv.receive(segWire({ sn, data: f })); for (const m of res.messages) deliveredHex.push(m.toString('hex')); }
    // Drain all unacked
    for (let drain = 0; drain < 600 && client.unackedCount() > 0; drain += 1) {
      const dgrams = client.buildDatagrams(rand, 4, true);
      for (const d of dgrams) {
        const mapped = rw.rewriteClient(d);
        if (!mapped || !mapped.length) continue;
        const res = srv.receive(mapped);
        for (const m of res.messages) deliveredHex.push(m.toString('hex'));
        if (res.ackWire) {
          const mappedAck = rw.rewriteServer(res.ackWire);
          client.onServerDatagram(mappedAck || Buffer.alloc(0));
        }
      }
      if (s2cQueue.length) {
        const rest = s2cQueue.splice(0);
        for (const raw of rest) client.onServerDatagram(rw.rewriteServer(raw) || Buffer.alloc(0));
      }
    }
    // Any injections held while a fragment group was open can now be released.
    assert.equal(rw.hasOpenFragmentGroup(), false, 'seed ' + seed + ': fragment group still open after drain');
    while (injQueue.length) {
      const f = injQueue.shift();
      injSentLog.push(f.toString('hex'));
      const sn = rw.allocateInjectSn();
      const res = srv.receive(segWire({ sn, data: f }));
      for (const m of res.messages) deliveredHex.push(m.toString('hex'));
    }
    assert.equal(client.acksForUnsent, 0, 'seed ' + seed + ': client got ACK for unsent sn');
    assert.equal(client.unaOutOfRange, 0, 'seed ' + seed + ': una out of range detail=' + JSON.stringify(client.firstUnaBad) + ' lastCliUna=' + rw.lastClientUna);
    assert.equal(client.ackRegressionCount, 0, 'seed ' + seed + ': una regressed');
    const countMap = (arr) => { const m = new Map(); for (const h of arr) m.set(h, (m.get(h) || 0) + 1); return m; };
    const nonInjDelivered = deliveredHex.filter((h) => Buffer.from(h, "hex").toString("utf8").startsWith("CM:"));
    const injDeliveredArr = deliveredHex.filter((h) => Buffer.from(h, "hex").toString("utf8").startsWith("INJ:"));
    const mapA = countMap(nonInjDelivered), mapB = countMap(client.sentFrames);
    let diffKeys = 0; const samples = [];
    for (const k of new Set([...mapA.keys(), ...mapB.keys()])) {
      const d = (mapA.get(k) || 0) - (mapB.get(k) || 0);
      if (d !== 0) { diffKeys += 1; if (samples.length < 5) samples.push({ len: k.length / 2, head: Buffer.from(k.slice(0, 36), 'hex').toString('utf8'), sent: mapB.get(k)||0, got: mapA.get(k)||0 }); }
    }
    assert.equal(diffKeys, 0, 'seed ' + seed + ' diffKeys=' + diffKeys + ' sample=' + JSON.stringify(samples));
    assert.deepEqual(countMap(injDeliveredArr), countMap(injSentLog), "seed " + seed + ": server delivered injection multiset mismatch");
    assert.equal(injQueue.length, 0, 'injection queue not drained');
  }
});
test('KCP rewrite: 50k segments endurance keeps memory bounded', () => {
  const rw = new KcpSnRewriter({ windowKeep: 256, mapCap: 8192 });
  let cliSn = 5000;
  for (let i = 0; i < 50000; i += 1) {
    const wire = segWire({ sn: cliSn, data: Buffer.from('m' + i) });
    cliSn += 1;
    const mapped = rw.rewriteClient(wire);
    const srvSn = mapped.readUInt32LE(16);
    const ack = segWire({ cmd: CMD_ACK, sn: srvSn, una: srvSn + 1 });
    rw.rewriteServer(ack);
    if (i % 3 === 0) {
      const injSn = rw.allocateInjectSn();
      const injAck = segWire({ cmd: CMD_ACK, sn: injSn, una: injSn + 1 });
      rw.rewriteServer(injAck);
    }
  }
  const st = rw.snapshotStats();
  assert.ok(st.trackedClientMaps < 20000, 'map too big: ' + st.trackedClientMaps);
  assert.ok(st.activeInjectSetSize < 30000, 'set too big: ' + st.activeInjectSetSize);
  assert.ok(st.historyArrayLen < 60000, 'array too big: ' + st.historyArrayLen);
  assert.ok(st.acksDroppedInjected > 1000);
});
test('KCP rewrite: reset on conv change clears stale state; retransmission reuses sn', () => {
  const rw = new KcpSnRewriter();
  const first = rw.rewriteClient(segWire({ sn: 10, data: Buffer.from('a') }));
  rw.allocateInjectSn();
  const second = rw.rewriteClient(segWire({ sn: 11, data: Buffer.from('b') }));
  assert.equal(second.readUInt32LE(16), first.readUInt32LE(16) + 2);
  const retrans = rw.rewriteClient(segWire({ sn: 10, data: Buffer.from('a-again') }));
  assert.equal(retrans.readUInt32LE(16), first.readUInt32LE(16));
  assert.ok(rw.injectedSet.size > 0);
  const other = segWire({ sn: 100, data: Buffer.from('c') });
  other.writeUInt32LE(0xdeadbeef, 0);
  rw.rewriteClient(other);
  assert.equal(rw.injectedSet.size, 0);
  assert.equal(rw.c2sMap.size, 1);
});