import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createDecoder, xorKeystream } from '../server/src/decoder.js';
import { buildFrame, buildHead, pbVarint, pbMessage, pbBytes } from '../server/src/proto-build.js';
import { parseDeep, pfield, pfields, numOf } from '../server/src/deep.js';

const KEY = Buffer.alloc(64, 0x33);
function seg(sn, data, conv = 0x11223344, token = 0x55667788) {
  const b = Buffer.alloc(32 + data.length);
  b.writeUInt32LE(conv >>> 0, 0);
  b.writeUInt32LE(token >>> 0, 4);
  b[8] = 0x51; b[9] = 0;
  b.writeUInt16LE(100, 10);
  b.writeUInt32LE(1, 12);
  b.writeUInt32LE(sn >>> 0, 16);
  b.writeUInt32LE(0, 20);
  b.writeUInt32LE(data.length, 24);
  data.copy(b, 32);
  return b;
}
function frame(cmdId, body) {
  return buildFrame(cmdId, buildHead({ rpcId: 1, clientSequenceId: 1, sentMs: Date.now() }), body);
}
function doubleField(fieldNo, value) {
  const tag = [];
  let v = (fieldNo << 3) | 1;
  while (v >= 0x80) { tag.push((v & 0x7f) | 0x80); v >>>= 7; }
  tag.push(v);
  const d = Buffer.alloc(8); d.writeDoubleLE(value);
  return Buffer.concat([Buffer.from(tag), d]);
}
function entityMsg(guid, type, configId, opts = {}) {
  const parts = [pbVarint(1, guid), pbVarint(2, type), pbVarint(3, configId)];
  if (opts.scale !== undefined) parts.push(doubleField(20, opts.scale));
  if (opts.pos) {
    parts.push(pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, opts.pos.x), pbVarint(2, 0), pbVarint(3, opts.pos.z)])])]));
  }
  return Buffer.concat(parts);
}
function notifyBody(entities) {
  return Buffer.concat(entities.map((e) => pbMessage(1, [e])));
}
function plainDecoder(extra = {}) {
  return createDecoder({ log: () => {}, stateFile: null, keyFile: null, starterFile: null, overridesFile: null, prismaticRulesFile: null, ...extra });
}

test('petit-pro: K1 bootstrap key unlocks cmd 102 f25 and derives the session key K0', () => {
  const boot = Buffer.alloc(4096, 0x5a);
  const k0 = Buffer.alloc(4096);
  for (let i = 0; i < k0.length; i += 1) k0[i] = (i * 37 + 11) & 0xff;
  const dec = plainDecoder({ bootstrapKey: boot, key: null, key2: null });
  const b64 = Buffer.from(k0.toString('base64'), 'ascii');
  const keyMsg = frame(102, pbBytes(25, b64));
  dec.onServerPacket({ payload: seg(1, xorKeystream(keyMsg, boot)) });
  assert.equal(dec.snapshot().gameFrames, 1);
  assert.equal(dec.getKeyInfo().derivedK0, true);
  assert.equal(dec.getKey().equals(k0), true);
  let sn = 2;
  for (let i = 0; i < 4; i += 1) {
    dec.onServerPacket({ payload: seg(sn++, xorKeystream(frame(5017, Buffer.alloc(0)), k0)) });
  }
  const snap = dec.snapshot();
  assert.equal(snap.gameFrames, 5);
  assert.equal(snap.derivedK0, true);
  assert.equal(snap.keyReady, true);
  assert.equal(snap.opaqueSync, 0);
  const sample = frame(5017, Buffer.alloc(0));
  assert.equal(dec.xorOut(xorKeystream(sample, k0)).equals(sample), true);
});

test('petit-pro: EntityData f20 maps to 1-3 size stars and cmd 5012 merges entity updates', () => {
  const dec = plainDecoder({ key: KEY });
  dec.setAutoCapture({ enabled: false });
  const body = notifyBody([
    entityMsg(101, 7, 41002, { scale: 1 }),
    entityMsg(102, 66, 44054, { scale: 50 }),
    entityMsg(103, 26, 43090, { scale: 99 }),
  ]);
  dec.onServerPacket({ payload: seg(1, xorKeystream(frame(5018, body), KEY)) });
  let list = dec.getCreatures();
  const byGuid = (id) => list.find((c) => c.guid === String(id));
  assert.equal(byGuid(101).sizeScale, 1);
  assert.equal(byGuid(101).sizeStar, 1);
  assert.equal(byGuid(102).sizeScale, 50);
  assert.equal(byGuid(102).sizeStar, 2);
  assert.equal(byGuid(103).sizeScale, 99);
  assert.equal(byGuid(103).sizeStar, 3);
  assert.equal(byGuid(102).kind, 'insect');
  assert.equal(byGuid(103).kind, 'shore');
  assert.ok(byGuid(102).nameZh);
  const upd = notifyBody([entityMsg(101, 7, 41002, { scale: 99, pos: { x: 123, z: 456 } })]);
  dec.onServerPacket({ payload: seg(2, xorKeystream(frame(5012, upd), KEY)) });
  list = dec.getCreatures();
  const c = byGuid(101);
  assert.equal(c.sizeScale, 99);
  assert.equal(c.sizeStar, 3);
  assert.equal(c.x, 123);
  assert.equal(c.z, 456);
  assert.equal(c.kind, 'fish');
  assert.ok(c.nameZh);
});

test('petit-pro: capture request selects the tool config by kind and uses fixed posInList aux', () => {
  const injected = [];
  const dec = plainDecoder({ key: KEY, onInject: (f) => injected.push(Buffer.from(f)) });
  dec.setAutoCapture({ enabled: false });
  const body = notifyBody([
    entityMsg(201, 7, 41002),
    entityMsg(202, 66, 44054),
    entityMsg(203, 26, 43090),
  ]);
  dec.onServerPacket({ payload: seg(1, xorKeystream(frame(5018, body), KEY)) });
  for (const [guid, tool] of [['201', 160], ['202', 236], ['203', 520]]) {
    const r = dec.captureOnce(guid, { force: true });
    assert.equal(r.ok, true, JSON.stringify(r));
    const f = injected[injected.length - 1];
    assert.equal(f.readUInt16BE(2), 125);
    const headLen = f.readUInt16BE(4);
    const bodyLen = f.readUInt32BE(6);
    const reqBody = f.subarray(10 + headLen, 10 + headLen + bodyLen);
    const fields = parseDeep(reqBody);
    assert.equal(numOf(pfield(fields, 2)), tool);
    assert.equal(numOf(pfield(fields, 11)), 1);
    const aux = pfield(fields, 14);
    assert.ok(aux && aux.m, 'missing f14 aux');
    assert.equal(numOf(pfield(aux.m, 1)), 889);
    assert.equal(numOf(pfield(aux.m, 2)), 441);
    assert.equal(numOf(pfield(aux.m, 3)), 1);
    assert.equal(numOf(pfield(fields, 3)), Number(guid));
  }
  assert.equal(injected.length, 3);
});

test('petit-pro: creature table resolves rarity conflicts and name variants', () => {
  const ci = JSON.parse(fs.readFileSync(new URL('../server/data/creature-info.json', import.meta.url), 'utf8'));
  assert.equal(ci['41021'].nameZh, '黄金鳉');
  assert.equal(ci['41021'].speciesRarity, 'purple');
  assert.equal(ci['41021'].qualityRank, 2);
  assert.equal(ci['41119'].nameZh, '大头蚓鳗');
  assert.equal(ci['41119'].speciesRarity, 'gold');
  assert.equal(ci['41270'].speciesRarity, 'white');
  assert.equal(ci['41008'].nameZh, '红月雷龙');
  assert.equal(ci['41008'].speciesRarity, 'gold');
  assert.equal(ci['41008'].rarity, 'Stellar');
  assert.equal(ci['41008'].qualityRank, 3);
});

test('capture: retcode 145 is treated as empty stamina, not a stale template', () => {
  const injected = [];
  const dec = plainDecoder({ key: KEY, onInject: (f) => injected.push(Buffer.from(f)) });
  dec.setAutoCapture({ enabled: false });
  dec.onServerPacket({ payload: seg(1, xorKeystream(frame(5018, notifyBody([entityMsg(301, 7, 41002, { pos: { x: 1, z: 2 } })])), KEY)) });
  dec.setAutoCapture({ enabled: true });
  assert.equal(injected.length, 1, 'auto capture should send one request');
  assert.equal(injected[0].readUInt16BE(2), 125);
  // server answers MapPlayAttackRsp retcode 145 (stamina is 0) for guid 301
  const rspBody = Buffer.concat([pbVarint(1, 145), pbVarint(4, 301)]);
  dec.onServerPacket({ payload: seg(2, xorKeystream(frame(124, rspBody), KEY)) });
  const cap = dec.autoCaptureState;
  assert.equal(cap.templateStale, false);
  assert.equal(cap.templateRejects, 0);
  assert.match(cap.lastError, /stamina is 0/);
  assert.equal(dec.snapshot().staminaPoints, 0);
  // with an empty bar no further capture request is fired
  dec.setAutoCapture({ enabled: true });
  assert.equal(injected.length, 1);
});
