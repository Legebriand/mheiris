import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import dgram from 'node:dgram';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { xorKeystream } from '../server/src/decoder.js';
import { buildFrame, buildHead, pbVarint, pbMessage } from '../server/src/proto-build.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const NODE = path.join(ROOT, 'runtime', 'node.exe');
const TMP = path.join(HERE, '.tmp-smoke');
fs.mkdirSync(TMP, { recursive: true });

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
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

function spawnCli(args, envExtra = {}) {
  const child = spawn(NODE, ['cli.js', ...args], {
    cwd: ROOT,
    env: { ...process.env, ...envExtra },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = ''; let err = '';
  child.stdout.on('data', (c) => { out += c.toString('utf8'); });
  child.stderr.on('data', (c) => { err += c.toString('utf8'); });
  return { child, get out() { return out; }, get err() { return err; } };
}

test('smoke: cli --relay-only --no-open serves the authenticated local web radar and quits cleanly', async () => {
  const udpPort = await findFreeUdpPort();
  const stateFile = path.join(TMP, 'state-cache.json');
  try { fs.rmSync(stateFile, { force: true }); } catch { /* ignore */ }
  const proc = spawnCli(['--relay-only', '--no-open', '--port', '0', '--udp-port', String(udpPort), '--token', 'smoketoken'], { PP_STATE_FILE: stateFile });
  let exited = false;
  proc.child.once('exit', () => { exited = true; });
  try {
    const deadline = Date.now() + 15000;
    let match = null;
    while (Date.now() < deadline) {
      match = /web radar: (http:\/\/127\.0\.0\.1:(\d+)\/#t=([0-9a-f]+))/.exec(proc.out);
      if (match) break;
      if (exited) throw new Error('cli exited early code=' + proc.child.exitCode + ' out=' + proc.out + ' err=' + proc.err);
      await delay(80);
    }
    assert.ok(match, 'web radar URL not printed: ' + proc.out + ' / ' + proc.err);
    const port = Number(match[2]);
    const token = match[3];
    const base = 'http://127.0.0.1:' + port;
    const home = await fetch(base + '/');
    assert.equal(home.status, 200);
    assert.match(await home.text(), /radarCanvas/);
    const noAuth = await fetch(base + '/api/state');
    assert.equal(noAuth.status, 401);
    const stateRes = await fetch(base + '/api/state', { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(stateRes.status, 200);
    const st = await stateRes.json();
    assert.equal(st.ok, true);
    assert.equal(st.ready, true);
    assert.ok(Array.isArray(st.creatures));
    assert.equal(st.autoCapture.skipPrismatic, true);
    const act = await fetch(base + '/api/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, Authorization: 'Bearer ' + token },
      body: JSON.stringify({ action: 'capture-set', enabled: false }),
    });
    assert.equal(act.status, 200);
    const actJson = await act.json();
    assert.equal(actJson.ok, true);
    assert.equal(actJson.state.enabled, false);
    proc.child.stdin.write('quit\n');
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('cli did not exit after quit; out=' + proc.out + ' err=' + proc.err)), 10000);
      proc.child.once('exit', (c) => { clearTimeout(timer); resolve(c); });
    });
    assert.equal(code, 0, 'expected clean exit code 0, got ' + code + ' err=' + proc.err);
    await assert.rejects(() => fetch(base + '/api/state', { headers: { Authorization: 'Bearer ' + token } }));
  } finally {
    if (!exited) { try { proc.child.kill(); } catch { /* ignore */ } }
  }
});

test('smoke: cli --replay runs fully offline and prints creature info', async () => {
  const key = Buffer.alloc(32, 0x7b);
  const keyFile = path.join(TMP, 'replay-key.bin');
  fs.writeFileSync(keyFile, key);
  const entity = Buffer.concat([pbVarint(1, 9001), pbVarint(2, 7), pbVarint(3, 41008)]);
  const frame = buildFrame(5018, buildHead({ rpcId: 1, clientSequenceId: 1, sentMs: Date.now() }), pbMessage(1, [entity]));
  const seg = Buffer.alloc(32 + frame.length);
  seg.writeUInt32LE(0x12345678, 0); seg.writeUInt32LE(0x87654321, 4); seg[8] = 0x51; seg[9] = 0;
  seg.writeUInt16LE(64, 10); seg.writeUInt32LE(1, 12); seg.writeUInt32LE(1, 16); seg.writeUInt32LE(0, 20);
  seg.writeUInt32LE(frame.length, 24); xorKeystream(frame, key).copy(seg, 32);
  const dump = path.join(TMP, 'replay.jsonl');
  fs.writeFileSync(dump, JSON.stringify({ at: Date.now(), dir: 's2c', src: '127.0.0.1', sport: 5341, dst: '127.0.0.1', dport: 50000, len: seg.length, data: seg.toString('base64') }) + '\n', 'utf8');
  const proc = spawnCli(['--replay', dump, '--key-file', keyFile]);
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('replay timeout out=' + proc.out + ' err=' + proc.err)), 15000);
    proc.child.once('exit', (c) => { clearTimeout(timer); resolve(c); });
  });
  assert.equal(code, 0, 'replay exit code; out=' + proc.out + ' err=' + proc.err);
  assert.match(proc.out, /replay: 1 packets/);
  assert.match(proc.out, /红月雷龙/);
  assert.match(proc.out, /rarity=gold/);
  assert.match(proc.out, /prismatic=unknown/);
  assert.equal(proc.out.includes('web radar:'), false);
});

test('smoke: cli --help lists web and replay options', async () => {
  const proc = spawnCli(['--help']);
  const code = await new Promise((resolve) => proc.child.once('exit', resolve));
  assert.equal(code, 0);
  assert.match(proc.out, /--web-port/);
  assert.match(proc.out, /--no-web/);
  assert.match(proc.out, /--no-open/);
  assert.match(proc.out, /--replay/);
});
