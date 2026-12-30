import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { replayDump, formatReplaySummary } from '../server/src/replay.js';
import { createDecoder, xorKeystream } from '../server/src/decoder.js';
import { buildFrame, buildHead, pbVarint, pbMessage } from '../server/src/proto-build.js';
import { analyze } from '../tools/analyze-prismatic.mjs';

const TMP = path.join(path.dirname(fileURLToPath(import.meta.url)), '.tmp-rarity');
fs.mkdirSync(TMP, { recursive: true });
const KEY = Buffer.alloc(32, 0x5c);
const CONV = 0x33445566;
const TOKEN = 0x778899aa;

function entityMsg(guid, configId, opts = {}) {
  const parts = [pbVarint(1, guid), pbVarint(2, opts.type ?? 7), pbVarint(3, configId)];
  if (opts.pos) parts.push(pbMessage(4, [pbMessage(101, [pbVarint(1, Math.round(opts.pos.x * 100)), pbVarint(2, Math.round(opts.pos.z * 100)), pbVarint(3, 1)])]));
  if (opts.extraField) parts.push(pbVarint(opts.extraField, opts.extraValue ?? 1));
  return Buffer.concat(parts);
}
function s2cFrame(entities) {
  const head = buildHead({ rpcId: 1, clientSequenceId: 1, sentMs: Date.now() });
  const body = Buffer.concat(entities.map((e) => pbMessage(1, [e])));
  return buildFrame(5018, head, body);
}
function kcpSeg(sn, data) {
  const b = Buffer.alloc(32 + data.length);
  b.writeUInt32LE(CONV, 0);
  b.writeUInt32LE(TOKEN, 4);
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
function writeDump(name, frames) {
  const file = path.join(TMP, name + '.jsonl');
  const lines = frames.map((frame, i) => JSON.stringify({
    at: Date.now(), dir: 's2c', src: '127.0.0.1', sport: 5341, dst: '127.0.0.1', dport: 50000,
    len: 0, data: kcpSeg(i + 1, xorKeystream(frame, KEY)).toString('base64'),
  }));
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
  return file;
}
function writeKey(name) {
  const file = path.join(TMP, name + '.bin');
  fs.writeFileSync(file, KEY);
  return file;
}

test('replay + creature info: zh name, static rarity, icon, codex and coordinates are populated', async () => {
  const keyFile = writeKey('key1');
  const dump = writeDump('static', [
    s2cFrame([entityMsg(1001, 41008, { pos: { x: 10, z: 20 } })]),
    s2cFrame([entityMsg(1002, 41001, { pos: { x: -5.5, z: 3.25 } })]),
  ]);
  const res = await replayDump({ file: dump, keyFile });
  assert.equal(res.packets, 2);
  assert.equal(res.snapshot.gameFrames, 2);
  const a = res.creatures.find((c) => c.guid === '1001');
  assert.ok(a);
  assert.equal(a.nameZh, '红月雷龙');
  assert.equal(a.displayName, '红月雷龙');
  assert.equal(a.speciesRarity, 'gold');
  assert.equal(a.prismatic, null);
  assert.ok(a.icon && a.icon.includes('41008'));
  assert.ok(a.codex && a.codex.region);
  assert.equal(a.x, 10);
  assert.equal(a.z, 20);
  const b = res.creatures.find((c) => c.guid === '1002');
  assert.equal(b.nameZh, '三色锦鲤');
  assert.equal(b.speciesRarity, 'purple');
  const summary = formatReplaySummary(res);
  assert.match(summary, /红月雷龙/);
  assert.match(summary, /prismatic=unknown/);
});

test('prismatic: user override wins; only validated rules decide true/false; otherwise unknown', async () => {
  const keyFile = writeKey('key2');
  const dump = writeDump('prism', [
    s2cFrame([entityMsg(1001, 41008), entityMsg(1002, 41002, { extraField: 50, extraValue: 1 }), entityMsg(1003, 41002)]),
  ]);
  const overridesFile = path.join(TMP, 'overrides.json');
  fs.writeFileSync(overridesFile, JSON.stringify({ '41008': { prismatic: true, nameZh: '测试鱼', speciesRarity: 'green' } }), 'utf8');
  let res = await replayDump({ file: dump, keyFile, overridesFile });
  let a = res.creatures.find((c) => c.guid === '1001');
  assert.equal(a.prismatic, true);
  assert.equal(a.prismaticSource, 'override');
  assert.equal(a.nameZh, '测试鱼');
  assert.equal(a.speciesRarity, 'green');
  let b = res.creatures.find((c) => c.guid === '1002');
  assert.equal(b.prismatic, null);

  const rulesFile = path.join(TMP, 'rules.json');
  fs.writeFileSync(rulesFile, JSON.stringify({ enabled: true, validated: true, rules: [{ field: 50, equals: 1 }] }), 'utf8');
  res = await replayDump({ file: dump, keyFile, overridesFile, prismaticRulesFile: rulesFile });
  a = res.creatures.find((c) => c.guid === '1001');
  assert.equal(a.prismatic, true);
  assert.equal(a.prismaticSource, 'override');
  b = res.creatures.find((c) => c.guid === '1002');
  assert.equal(b.prismatic, true);
  assert.equal(b.prismaticSource, 'rule');
  const c = res.creatures.find((c) => c.guid === '1003');
  assert.equal(c.prismatic, false);
  assert.equal(c.prismaticSource, 'rule');

  fs.writeFileSync(rulesFile, JSON.stringify({ enabled: true, validated: false, rules: [{ field: 50, equals: 1 }] }), 'utf8');
  res = await replayDump({ file: dump, keyFile, prismaticRulesFile: rulesFile });
  b = res.creatures.find((c) => c.guid === '1002');
  assert.equal(b.prismatic, null);
});

test('capture policy: skipPrismatic blocks only prismatic===true; unknown policy switches to skip', () => {
  const overridesFile = path.join(TMP, 'overrides-policy.json');
  fs.writeFileSync(overridesFile, JSON.stringify({ '41008': { prismatic: true } }), 'utf8');
  const dec = createDecoder({ log: () => {}, stateFile: null, keyFile: null, starterFile: null, key: KEY, overridesFile, prismaticRulesFile: null });
  const frame1 = s2cFrame([entityMsg(1001, 41008), entityMsg(1002, 41001)]);
  dec.onServerPacket({ payload: kcpSeg(1, xorKeystream(frame1, KEY)) });
  const blocked = dec.captureOnce('1001');
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /prismatic/);
  const normal = dec.captureOnce('1002');
  assert.equal(normal.ok, false);
  assert.match(normal.error, /no injector|no valid capture template/);
  dec.setAutoCapture({ unknownPrismaticPolicy: 'skip' });
  const unknownSkipped = dec.captureOnce('1002');
  assert.equal(unknownSkipped.ok, false);
  assert.match(unknownSkipped.error, /prismatic-unknown/);
  dec.setAutoCapture({ unknownPrismaticPolicy: 'catch', skipPrismatic: false });
  const allowed = dec.captureOnce('1001');
  assert.equal(allowed.ok, false);
  assert.match(allowed.error, /no injector|no valid capture template/);
  assert.match(dec.captureOnce('9999').error, /unknown creature/);
});

test('analyze-prismatic: reports separating field honestly and needs both labels', async () => {
  const keyFile = writeKey('key3');
  const dump = writeDump('analyze', [
    s2cFrame([entityMsg(2001, 41008, { extraField: 50, extraValue: 1 }), entityMsg(2002, 41008)]),
  ]);
  const labelsFile = path.join(TMP, 'labels.json');
  fs.writeFileSync(labelsFile, JSON.stringify({ 2001: true, 2002: false }), 'utf8');
  const rep = await analyze({ dump, labels: labelsFile, keyFile, verbose: false });
  assert.equal(rep.labeledTrue, 1);
  assert.equal(rep.labeledFalse, 1);
  assert.ok(rep.separatingFields.some((x) => x.field === 50), JSON.stringify(rep));
  assert.deepEqual(rep.candidateRule, { field: 50, equals: 1 });
  assert.match(rep.verdict, /candidate/);
  const emptyLabels = path.join(TMP, 'labels-empty.json');
  fs.writeFileSync(emptyLabels, '{}', 'utf8');
  const rep2 = await analyze({ dump, labels: emptyLabels, keyFile, verbose: false });
  assert.match(rep2.verdict, /insufficient/);
  assert.equal(rep2.candidateRule, null);
});
