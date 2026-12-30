import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDecoder, xorKeystream } from '../server/src/decoder.js';

function kcpPush(sn, data, conv = 0x2222, token = 0x88) {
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

test('decoder: flush writes atomically, keeps .bak, and loadState recovers from corrupt main', () => {
  const baseTmp = path.join(path.dirname(fileURLToPath(import.meta.url)), '.tmp-persist');
  fs.mkdirSync(baseTmp, { recursive: true });
  const dir = fs.mkdtempSync(path.join(baseTmp, 'run-'));
  const stateFile = path.join(dir, 'state-cache.json');
  try {
    const key = Buffer.alloc(32, 0x44);
    const dec = createDecoder({ log: () => {}, stateFile, keyFile: null, starterFile: null, key });
    let sn = 10;
    dec.onClientPacket({ payload: kcpPush(sn++, xorKeystream(plainFrame(5017), key)) });
    assert.equal(dec.flush(), true);
    assert.equal(fs.existsSync(stateFile), true);
    assert.equal(fs.existsSync(stateFile + '.tmp'), false);
    const first = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.ok(first.at > 0);
    dec.onClientPacket({ payload: kcpPush(sn++, xorKeystream(plainFrame(5017), key)) });
    assert.equal(dec.flush(), true);
    assert.equal(fs.existsSync(stateFile + '.bak'), true);
    const bak = JSON.parse(fs.readFileSync(stateFile + '.bak', 'utf8'));
    assert.equal(bak.at, first.at);
    fs.writeFileSync(stateFile, '{not valid json', 'utf8');
    fs.writeFileSync(stateFile + '.bak', JSON.stringify({ ...bak, at: Date.now(), playerUid: 777, playerName: 'Tester' }), 'utf8');
    const dec2 = createDecoder({ log: () => {}, stateFile, keyFile: null, starterFile: null });
    assert.equal(dec2.playerState.uid, 777);
    assert.equal(dec2.playerState.name, 'Tester');
    const dec3 = createDecoder({ log: () => {}, stateFile: null, keyFile: null, starterFile: null });
    assert.equal(dec3.flush(), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
