import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { KeyReaderService } from '../client/key-reader.js';
import { createDecoder, xorKeystream } from '../server/src/decoder.js';

class FakeChild extends EventEmitter {
  constructor(handler) {
    super();
    this.exitCode = null;
    this.killed = false;
    this.writes = [];
    this.stdout = new EventEmitter();
    this.stdout.setEncoding = () => {};
    this.stderr = new EventEmitter();
    const self = this;
    this.stdin = {
      write(text) {
        self.writes.push(text);
        for (const raw of String(text).split('\n')) {
          const line = raw.trim();
          if (!line) continue;
          if (line === 'QUIT') { self.exitCode = 0; self.emit('exit', 0); continue; }
          handler(line, self);
        }
        return true;
      },
      end() {},
    };
  }
  reply(line) { this.stdout.emit('data', line + '\n'); }
  kill() { this.killed = true; this.exitCode = 0; this.emit('exit', 0); }
}

test('KeyReaderService: resident child, request pairing, timeout respawn and close', async () => {
  const spawned = [];
  const spawnImpl = (cmd, args) => {
    const child = new FakeChild((line, c) => {
      const sp = line.indexOf(' ');
      const reqId = sp < 0 ? line : line.slice(0, sp);
      const pid = sp < 0 ? null : Number(line.slice(sp + 1));
      const delay = reqId === '1' ? 30 : 5;
      setTimeout(() => {
        if (c.exitCode !== null) return;
        c.reply(reqId + ' ' + JSON.stringify({ pid: pid || 4242, flag: 3, key1: 'QUJD', key2: 'REVG' }));
      }, delay);
    });
    spawned.push({ cmd, args, child });
    return child;
  };
  const svc = new KeyReaderService({ processName: 'TestGame', keyRvas: { key1: '0x111', key2: '0x222', flag: '0x333' }, spawnImpl, timeoutMs: 500 });
  const [a, b] = await Promise.all([svc.readKey(), svc.readKey(999)]);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].args.includes('TestGame'), true);
  assert.equal(spawned[0].args.includes('0x111'), true);
  assert.equal(spawned[0].args.includes('0x333'), true);
  assert.equal(a.pid, 4242);
  assert.equal(b.pid, 999);
  // second round reuses the same resident process
  const c = await svc.readKey();
  assert.equal(c.pid, 4242);
  assert.equal(spawned.length, 1);
  // timeout kills the child; next read respawns a fresh one
  const slowSpawn = (cmd, args) => {
    const child = new FakeChild(() => { /* never replies */ });
    spawned.push({ cmd, args, child });
    return child;
  };
  const svc2 = new KeyReaderService({ processName: 'TestGame', spawnImpl: slowSpawn, timeoutMs: 40 });
  await assert.rejects(() => svc2.readKey(), /timeout/);
  assert.equal(spawned[spawned.length - 1].child.killed, true);
  const svc3 = new KeyReaderService({ processName: 'TestGame', spawnImpl, timeoutMs: 500 });
  const ok = await svc3.readKey();
  assert.equal(ok.pid, 4242);
  svc3.close();
  assert.equal(spawned[spawned.length - 1].child.writes.some((w) => w.includes('QUIT')), true);
  await assert.rejects(() => svc3.readKey(), /closed/);
});

function kcpPush(sn, data, conv = 0x1234, token = 0x99) {
  const b = Buffer.alloc(32 + data.length);
  b.writeUInt32LE(conv, 0);
  b.writeUInt32LE(token, 4);
  b[8] = 0x51;
  b[9] = 0;
  b.writeUInt16LE(64, 10);
  b.writeUInt32LE(1, 12);
  b.writeUInt32LE(sn, 16);
  b.writeUInt32LE(0, 20);
  b.writeUInt32LE(data.length, 24);
  data.copy(b, 32);
  return b;
}

function plainFrame(cmdId) {
  const b = Buffer.alloc(12);
  b.writeUInt16LE(0x6745, 0);
  b.writeUInt16BE(cmdId, 2);
  b.writeUInt16BE(0, 4);
  b.writeUInt32BE(0, 6);
  b.writeUInt16LE(0xab89, 10);
  return b;
}

function makeDecoder(extra = {}) {
  return createDecoder({ log: () => {}, stateFile: null, keyFile: null, starterFile: null, ...extra });
}

test('decoder: selects candidate key automatically and keyReady/phase2Ready track real decode success', () => {
  const wrong = Buffer.alloc(64, 0x11);
  const good = Buffer.alloc(64, 0x5a);
  const dec = makeDecoder({ key: wrong, key2: good });
  let sn = 100;
  const send = (frame, key) => {
    const enc = xorKeystream(frame, key);
    dec.onClientPacket({ payload: kcpPush(sn++, enc) });
  };
  const f = plainFrame(5017);
  for (let i = 0; i < 4; i += 1) send(f, good);
  assert.equal(dec.snapshot().gameFrames, 4);
  assert.equal(dec.snapshot().keyReady, false);
  send(f, good);
  const snap = dec.snapshot();
  assert.equal(snap.gameFrames, 5);
  assert.equal(snap.keyReady, true);
  assert.equal(snap.phase2Ready, true);
  assert.equal(snap.activeKey, 2);
  assert.equal(dec.getKey().equals(good), true);
  assert.equal(dec.xorOut(xorKeystream(f, good)).equals(f), true);
  // garbage frames break keyReady after 3 consecutive failures
  const garbage = Buffer.alloc(64, 0x77);
  for (let i = 0; i < 3; i += 1) {
    dec.onClientPacket({ payload: kcpPush(sn++, xorKeystream(garbage, Buffer.alloc(64, 0x22))) });
  }
  const snap2 = dec.snapshot();
  assert.equal(snap2.keyReady, false);
  assert.equal(snap2.phase2Ready, false);
  assert.ok(snap2.keyFailures >= 3);
  // setKeys with key1 now matching restores readiness after 5 frames
  const good2 = Buffer.alloc(64, 0x33);
  dec.setKeys({ key1: good2, key2: good, flag: 7 });
  assert.equal(dec.getKeyInfo().flag, 7);
  for (let i = 0; i < 5; i += 1) send(f, good2);
  assert.equal(dec.snapshot().keyReady, true);
  assert.equal(dec.getKeyInfo().activeKeyC2S, 1);
});
