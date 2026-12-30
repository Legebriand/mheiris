import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { redactText, redactReportFile } from '../server/src/redact.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const TMP = path.join(HERE, '.tmp-redact');
fs.mkdirSync(TMP, { recursive: true });

test('redact: strips tokens, keys, UIDs and user paths while keeping useful diagnostics', () => {
  const secretToken = '2384fe19bed54102875f6b7613a0b3f4';
  const webToken = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const keyHex = 'ab'.repeat(32);
  const keyB64 = Buffer.alloc(64, 7).toString('base64');
  const sample = [
    'mheiris support report',
    'Generated: 2026-12-30',
    'relay listening on 127.0.0.1:9443 (egress udp 40001)',
    'web radar: http://127.0.0.1:51234/#t=' + webToken,
    'Authorization: Bearer ' + webToken,
    '{"type":"hello","token":"' + secretToken + '"}',
    '{"playerUid":123456789,"playerName":"SecretName","playerGuid":"987654321"}',
    'client-config token=' + secretToken + ' ok',
    'uid=99887766 userId=55443322',
    'key dump hex ' + keyHex,
    'key base64 ' + keyB64,
    'path C:\\Users\\Alice\\AppData\\mheiris',
    'version 1.0.0 scene 5001',
  ].join('\n');
  const r = redactText(sample);
  assert.equal(r.text.includes(secretToken), false, 'secret token leaked');
  assert.equal(r.text.includes(webToken), false, 'web token leaked');
  assert.equal(r.text.includes('123456789'), false, 'playerUid leaked');
  assert.equal(r.text.includes('SecretName'), false, 'playerName leaked');
  assert.equal(r.text.includes('987654321'), false, 'playerGuid leaked');
  assert.equal(r.text.includes('99887766'), false, 'uid leaked');
  assert.equal(r.text.includes('55443322'), false, 'userId leaked');
  assert.equal(r.text.includes(keyHex), false, 'hex key leaked');
  assert.equal(r.text.includes(keyB64), false, 'base64 key leaked');
  assert.equal(r.text.includes('Alice'), false, 'username leaked');
  assert.match(r.text, /\[REDACTED/);
  assert.match(r.text, /relay listening on 127\.0\.0\.1:9443/);
  assert.match(r.text, /version 1\.0\.0 scene 5001/);
  assert.ok(r.totalHits >= 8, 'hits=' + r.totalHits);
  assert.ok(r.hits['web-token-hash'] >= 1);
  assert.ok(r.hits['bearer'] >= 1);
  assert.ok(r.hits['json-secret'] >= 1);
  assert.ok(r.hits['json-identity'] >= 1);
  assert.ok(r.hits['user-path'] >= 1);
});

test('redact: report file roundtrip and cli --redact-support', () => {
  const inFile = path.join(TMP, 'report.txt');
  const outFile = path.join(TMP, 'report-redacted.txt');
  fs.writeFileSync(inFile, 'web radar: http://127.0.0.1:5555/#t=deadbeefdeadbeefdeadbeefdeadbeef\nplayerUid=42\nkeep me\n', 'utf8');
  const res = redactReportFile(inFile, outFile);
  assert.equal(res.changed, true);
  const text = fs.readFileSync(outFile, 'utf8');
  assert.equal(text.includes('deadbeef'), false);
  assert.equal(text.includes('playerUid=42'), false);
  assert.match(text, /keep me/);
  const cliIn = path.join(TMP, 'cli-report.txt');
  fs.writeFileSync(cliIn, 'token=supersecrettoken12345\nkeep line\n', 'utf8');
  const r = spawnSync(path.join(ROOT, 'runtime', 'node.exe'), ['cli.js', '--redact-support', cliIn], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /redacted support report/);
  const after = fs.readFileSync(cliIn, 'utf8');
  assert.equal(after.includes('supersecrettoken12345'), false);
  assert.match(after, /keep line/);
});
