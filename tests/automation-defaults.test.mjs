import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDecoder } from '../server/src/decoder.js';
import { createWebRadar } from '../server/src/web-radar.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
function mk(opts = {}) { return createDecoder({ log: () => {}, keyFile: null, starterFile: null, overridesFile: null, prismaticRulesFile: null, ...opts }); }
function assertAllOff(dec) {
  const m = dec.autoMasterState;
  assert.equal(m.enabled, false);
  assert.equal(m.capture, false);
  assert.equal(m.eat, false);
  assert.equal(m.cook, false);
  assert.equal(m.gather, false);
  assert.equal(m.water, false);
  assert.equal(m.reload, false);
  assert.equal(dec.autoCaptureState.enabled, false);
  assert.equal(dec.autoEatState.enabled, false);
  assert.equal(dec.autoCookState.enabled, false);
  assert.equal(dec.autoGatherState.enabled, false);
  assert.equal(dec.autoWaterState.enabled, false);
  assert.equal(dec.rapidSyncState.enabled, false);
  assert.equal(dec.autoRefreshState.enabled, false);
}

test('automation defaults: everything starts OFF even with an old state-cache saying enabled', () => {
  assertAllOff(mk({ stateFile: null }));
  const baseTmp = path.join(HERE, '.tmp-automation');
  fs.mkdirSync(baseTmp, { recursive: true });
  const stateFile = path.join(baseTmp, 'state-cache.json');
  fs.writeFileSync(stateFile, JSON.stringify({
    at: Date.now(), autoCaptureEnabled: true, autoEatEnabled: true, autoCookEnabled: true,
    autoRefreshEnabled: true, rapidSyncEnabled: true, autoGather: { enabled: true }, autoWater: { enabled: true },
  }), 'utf8');
  try {
    const dec = mk({ stateFile });
    assertAllOff(dec);
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});

test('automation master switch enables capture/eat/cook/gather/water but not scene reload', () => {
  const dec = mk({ stateFile: null });
  const on = dec.setAutoMaster(true);
  assert.equal(on.enabled, true);
  assert.equal(on.capture, true);
  assert.equal(on.eat, true);
  assert.equal(on.cook, true);
  assert.equal(on.gather, true);
  assert.equal(on.water, true);
  assert.equal(on.reload, false, 'reload must be enabled separately');
  dec.setReloadMode('rapid');
  assert.equal(dec.autoMasterState.reload, true);
  const off = dec.setAutoMaster(false);
  assert.equal(off.enabled, false);
  assert.equal(dec.autoCaptureState.enabled, false);
  assert.equal(dec.rapidSyncState.enabled, false);
  assert.equal(dec.autoRefreshState.enabled, false);
});

test('automation master switch is exposed by the web radar action/state API', () => {
  const dec = mk({ stateFile: null });
  const web = createWebRadar({ relay: { decoder: dec }, port: 0 });
  assert.equal(web._buildState(dec).autoMaster.enabled, false);
  const res = web._applyAction(dec, { action: 'auto-master', enabled: true });
  assert.equal(res.ok, true);
  assert.equal(res.state.capture, true);
  assert.equal(web._buildState(dec).autoMaster.reload, false);
  const off = web._applyAction(dec, { action: 'auto-master', enabled: false });
  assert.equal(off.state.enabled, false);
});

test('starter profile ships with automation disabled', () => {
  const sp = JSON.parse(fs.readFileSync(new URL('../server/starter-profile.json', import.meta.url), 'utf8'));
  assert.equal(sp.autoCaptureEnabled, false);
  assert.equal(sp.autoEatEnabled, false);
  assert.equal(sp.autoCookEnabled, false);
  assert.equal(sp.rapidSyncEnabled, false);
  assert.equal(sp.autoRefreshEnabled, false);
});

test('startup does not present a cached scene or position as live', () => {
  const baseTmp = path.join(HERE, '.tmp-stale-scene');
  fs.mkdirSync(baseTmp, { recursive: true });
  const stateFile = path.join(baseTmp, 'state-cache.json');
  fs.writeFileSync(stateFile, JSON.stringify({
    at: Date.now(), sceneId: 10000030, sceneEntities: 512, playerPos: { x: 5, y: 0, z: 3 },
    playerName: 'Tester', playerUid: 12345,
  }), 'utf8');
  try {
    const dec = mk({ stateFile });
    const snap = dec.snapshot();
    assert.equal(snap.sceneId, null, 'cached scene must not look live');
    assert.equal(snap.sceneEntities, 0);
    assert.equal(dec.playerState.pos, null, 'cached position must not look live');
    assert.equal(dec.playerState.name, 'Tester', 'identity still restored');
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});

test('auto on explains that it is waiting for the game session when no key is ready', () => {
  const dec = mk({ stateFile: null });
  const s = dec.setAutoMaster(true);
  assert.equal(s.enabled, true);
  const msgs = dec.events.map((e) => String(e.message || ''));
  assert.ok(msgs.some((m) => m.includes('waiting for game login/session key')), 'missing waiting hint');
});
