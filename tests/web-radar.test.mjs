import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createWebRadar } from '../server/src/web-radar.js';
import { createDecoder, xorKeystream } from '../server/src/decoder.js';
import { buildFrame, buildHead, pbVarint, pbMessage } from '../server/src/proto-build.js';

const KEY = Buffer.alloc(32, 0x6d);
const TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const CONV = 0x44556677;
const KTOKEN = 0x11223344;

function entityMsg(guid, configId) {
  return Buffer.concat([pbVarint(1, guid), pbVarint(2, 7), pbVarint(3, configId)]);
}
function s2cFrame(entities) {
  const head = buildHead({ rpcId: 1, clientSequenceId: 1, sentMs: Date.now() });
  const body = Buffer.concat(entities.map((e) => pbMessage(1, [e])));
  return buildFrame(5018, head, body);
}
function kcpSeg(sn, data) {
  const b = Buffer.alloc(32 + data.length);
  b.writeUInt32LE(CONV, 0);
  b.writeUInt32LE(KTOKEN, 4);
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
function makeDecoder() {
  const dec = createDecoder({ log: () => {}, stateFile: null, keyFile: null, starterFile: null, key: KEY, overridesFile: null, prismaticRulesFile: null });
  const frame = s2cFrame([entityMsg(7001, 41008), entityMsg(7002, 41001)]);
  dec.onServerPacket({ payload: kcpSeg(1, xorKeystream(frame, KEY)) });
  return dec;
}
function rawRequest({ port, method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test('web radar: static files, auth, host/origin/content-type/body-size guards', async () => {
  const dec = makeDecoder();
  const web = createWebRadar({ relay: { decoder: dec }, port: 0, token: TOKEN });
  const info = await web.start();
  const port = info.port;
  const base = 'http://127.0.0.1:' + port;
  try {
    const home = await fetch(base + '/');
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-type'), /text\/html/);
    assert.match(home.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(home.headers.get('access-control-allow-origin'), null);
    const html = await home.text();
    assert.match(html, /radarCanvas/);
    assert.match(html, /app\.js/);
    const js = await fetch(base + '/static/app.js');
    assert.equal(js.status, 200);
    assert.match(await js.text(), /api\/state/);
    const css = await fetch(base + '/static/style.css');
    assert.equal(css.status, 200);
    const icon = await fetch(base + '/static/icons/creatures/41008.png');
    assert.equal(icon.status, 200);
    assert.equal(icon.headers.get('content-type'), 'image/png');
    const trav = await fetch(base + '/static/%2e%2e/server/src/decoder.js');
    assert.equal(trav.status, 404);
    const noAuth = await fetch(base + '/api/state');
    assert.equal(noAuth.status, 401);
    const badAuth = await fetch(base + '/api/state', { headers: { Authorization: 'Bearer wrong' } });
    assert.equal(badAuth.status, 401);
    const okAuth = await fetch(base + '/api/state', { headers: { Authorization: 'Bearer ' + TOKEN } });
    assert.equal(okAuth.status, 200);
    const st = await okAuth.json();
    assert.equal(st.ok, true);
    assert.equal(st.ready, true);
    assert.equal(st.creatures.length, 2);
    assert.equal(st.creatures.find((c) => c.guid === '7001').nameZh, '红月雷龙');
    assert.equal(st.creatures.find((c) => c.guid === '7001').speciesRarity, 'gold');
    assert.equal(st.creatures.find((c) => c.guid === '7001').prismatic, null);
    assert.equal(st.autoCapture.skipPrismatic, true);
    assert.equal(st.autoCapture.unknownPrismaticPolicy, 'catch');
    // Host header spoof is rejected (DNS rebinding guard)
    const spoof = await rawRequest({ port, headers: { Host: 'evil.example:' + port, Authorization: 'Bearer ' + TOKEN } });
    assert.equal(spoof.status, 403);
    // POST guards
    const postNoAuth = await fetch(base + '/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: '{}' });
    assert.equal(postNoAuth.status, 401);
    const postBadOrigin = await fetch(base + '/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example', Authorization: 'Bearer ' + TOKEN }, body: '{}' });
    assert.equal(postBadOrigin.status, 403);
    const postWrongType = await fetch(base + '/api/action', { method: 'POST', headers: { 'Content-Type': 'text/plain', Origin: base, Authorization: 'Bearer ' + TOKEN }, body: '{}' });
    assert.equal(postWrongType.status, 415);
    const big = JSON.stringify({ action: 'capture-set', pad: 'x'.repeat(70 * 1024) });
    const postBig = await fetch(base + '/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, Authorization: 'Bearer ' + TOKEN }, body: big }).catch((e) => ({ status: 413, error: e }));
    assert.equal(postBig.status, 413);
    const del = await fetch(base + '/api/state', { method: 'DELETE', headers: { Authorization: 'Bearer ' + TOKEN } });
    assert.equal(del.status, 405);
  } finally {
    await web.stop();
  }
  await assert.rejects(() => fetch(base + '/api/state', { headers: { Authorization: 'Bearer ' + TOKEN } }));
});

test('web radar: action API drives decoder automation, policy and capture', async () => {
  const dec = makeDecoder();
  const web = createWebRadar({ relay: { decoder: dec }, port: 0, token: TOKEN });
  const info = await web.start();
  const base = 'http://127.0.0.1:' + info.port;
  const post = async (body) => {
    const r = await fetch(base + '/api/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Authorization: 'Bearer ' + TOKEN },
      body: JSON.stringify(body),
    });
    return { status: r.status, json: await r.json() };
  };
  try {
    let r = await post({ action: 'capture-set', enabled: false, skipPrismatic: false, unknownPrismaticPolicy: 'skip', skipSpecialShadow: true });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(dec.autoCaptureState.enabled, false);
    assert.equal(dec.autoCaptureState.skipPrismatic, false);
    assert.equal(dec.autoCaptureState.unknownPrismaticPolicy, 'skip');
    assert.equal(dec.autoCaptureState.skipSpecialShadow, true);
    r = await post({ action: 'eat-set', enabled: false, thresholdPct: 25 });
    assert.equal(r.json.ok, true);
    assert.equal(dec.autoEatState.enabled, false);
    assert.equal(dec.autoEatState.thresholdPct, 25);
    r = await post({ action: 'gather-set', enabled: true, rangeM: 12 });
    assert.equal(r.json.ok, true);
    assert.equal(dec.autoGatherState.enabled, true);
    assert.equal(dec.autoGatherState.rangeM, 12);
    r = await post({ action: 'gather-learn', category: 'drop' });
    assert.equal(r.json.ok, true);
    assert.equal(dec.gatherLearnState.category, 'drop');
    r = await post({ action: 'gather-cancel' });
    assert.equal(r.json.ok, true);
    assert.equal(dec.gatherLearnState.category, null);
    r = await post({ action: 'water-learn' });
    assert.equal(r.json.ok, true);
    assert.equal(dec.gatherLearnState.category, 'water');
    r = await post({ action: 'water-set', enabled: true });
    assert.equal(r.json.ok, true);
    assert.equal(dec.autoWaterState.enabled, true);
    r = await post({ action: 'capture', guid: '7001' });
    assert.equal(r.json.ok, false);
    assert.match(r.json.error, /unknown creature|no injector|prismatic/);
    r = await post({ action: 'travel', pointId: 999 });
    assert.equal(r.json.ok, false);
    r = await post({ action: 'nope' });
    assert.equal(r.json.ok, false);
    const st = await (await fetch(base + '/api/state', { headers: { Authorization: 'Bearer ' + TOKEN } })).json();
    assert.equal(st.autoCapture.skipPrismatic, false);
    assert.equal(st.autoEat.thresholdPct, 25);
    assert.equal(st.autoGather.enabled, true);
    assert.ok(st.autoWater && st.fastTravel && st.prismaticRules);
  } finally {
    await web.stop();
  }
});
