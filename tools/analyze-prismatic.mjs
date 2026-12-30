#!/usr/bin/env node
// Offline prismatic (\u70ab\u5f69) field analysis.
//
// Reads a relay --dump JSONL file plus a labels JSON file mapping creature guid
// -> true (prismatic) / false (normal). It collects raw top-level EntityData
// fields through the decoder and reports whether ANY field separates labeled
// prismatic creatures from normal creatures of the SAME configId.
//
// It never enables a rule by itself. If a separating field is found, it prints
// a candidate rule JSON; pass --write-rule to write server/prismatic-rules.local.json
// with validated:true only when you have verified the result in game.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { replayDump } from '../server/src/replay.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function parseArgs(argv) {
  const args = { dump: null, labels: null, keyFile: null, writeRule: false, verbose: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => { i += 1; if (i >= argv.length) throw new Error('missing value for ' + a); return argv[i]; };
    if (a === '--dump') args.dump = path.resolve(next());
    else if (a === '--labels') args.labels = path.resolve(next());
    else if (a === '--key-file') args.keyFile = path.resolve(next());
    else if (a === '--write-rule') args.writeRule = true;
    else if (a === '--verbose' || a === '-v') args.verbose = true;
    else if (a === '-h' || a === '--help') args.help = true;
    else throw new Error('unknown option: ' + a);
  }
  return args;
}

function fieldKey(sample, f) {
  const entries = sample.fields.filter((e) => e.f === f);
  if (!entries.length) return '<absent>';
  return entries.map((e) => e.w + ':' + (e.v !== undefined ? e.v : e.f32 !== undefined ? e.f32 : e.d !== undefined ? e.d : (e.raw || ''))).join('|');
}

export async function analyze({ dump, labels, keyFile, verbose }) {
  const labelMap = labels ? JSON.parse(fs.readFileSync(labels, 'utf8')) : {};
  const result = await replayDump({ file: dump, keyFile: keyFile || undefined, verbose: !!verbose, collectEntitySamples: true });
  const samples = result.decoder.getEntitySamples();
  const byGuid = new Map();
  for (const s of samples) byGuid.set(s.guid, s);
  let labeledTrue = 0; let labeledFalse = 0;
  const trueByCfg = new Map(); const falseByCfg = new Map();
  for (const [guid, s] of byGuid) {
    const raw = labelMap[guid];
    const label = raw && typeof raw === 'object' ? raw.prismatic : raw;
    if (label === true) { labeledTrue += 1; if (!trueByCfg.has(s.configId)) trueByCfg.set(s.configId, []); trueByCfg.get(s.configId).push(s); }
    else if (label === false) { labeledFalse += 1; if (!falseByCfg.has(s.configId)) falseByCfg.set(s.configId, []); falseByCfg.get(s.configId).push(s); }
  }
  const report = {
    samples: samples.length, uniqueGuids: byGuid.size, labeledTrue, labeledFalse,
    comparedConfigIds: [], separatingFields: [], verdict: '', candidateRule: null,
  };
  report.smallSample = labeledTrue < 2 || labeledFalse < 2;
  if (!labeledTrue || !labeledFalse) {
    report.verdict = 'insufficient labeled samples: need both prismatic (true) and normal (false) creatures in the dump';
    return report;
  }
  const cfgIds = [...trueByCfg.keys()].filter((id) => falseByCfg.has(id));
  report.comparedConfigIds = cfgIds;
  if (!cfgIds.length) {
    report.verdict = 'no configId has both prismatic and normal labeled samples';
    return report;
  }
  // Identity / type / config / location fields always vary between creatures and
  // must never be treated as a prismatic indicator.
  const EXCLUDED_FIELDS = new Set([1, 2, 3, 4]);
  const fieldNums = new Set();
  for (const s of samples) for (const e of s.fields) fieldNums.add(e.f);
  for (const f of fieldNums) {
    if (EXCLUDED_FIELDS.has(f)) continue;
    let separatesAll = true;
    const detail = [];
    for (const cid of cfgIds) {
      const trueVals = new Set(trueByCfg.get(cid).map((s) => fieldKey(s, f)));
      const falseVals = new Set(falseByCfg.get(cid).map((s) => fieldKey(s, f)));
      const overlap = [...trueVals].filter((v) => falseVals.has(v));
      // The field must be constant inside each class and differ between classes.
      if (overlap.length || trueVals.size !== 1 || falseVals.size !== 1) { separatesAll = false; break; }
      detail.push({ configId: cid, trueVals: [...trueVals], falseVals: [...falseVals] });
    }
    if (separatesAll) report.separatingFields.push({ field: f, detail });
  }
  if (report.separatingFields.length) {
    const best = report.separatingFields[0];
    const first = best.detail[0];
    const trueVals = new Set();
    for (const d of best.detail) for (const v of d.trueVals) trueVals.add(v);
    const v0 = [...trueVals][0] || '';
    const m = /^0:([-0-9.eE]+)$/.exec(v0);
    if (m && trueVals.size === 1) {
      const n = Number(m[1]);
      report.candidateRule = { field: best.field, ...(n === 0 ? { present: true } : { equals: n }) };
    } else if (trueVals.size === 1 && v0 === '<absent>') {
      report.candidateRule = { field: best.field, present: false };
    }
    report.verdict = 'candidate separating field(s) found: ' + report.separatingFields.map((x) => 'f' + x.field).join(', ') + ' (verify in game before enabling)';
    void first;
  } else {
    report.verdict = 'no single top-level field separates labeled prismatic vs normal creatures of the same configId';
  }
  return report;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log('usage: node tools/analyze-prismatic.mjs --dump <file.jsonl> --labels <labels.json> [--key-file <bin>] [--write-rule]'); return; }
  if (!args.dump) throw new Error('--dump is required');
  const report = await analyze(args);
  console.log(JSON.stringify(report, null, 2));
  if (args.writeRule && report.candidateRule) {
    const out = {
      enabled: true, validated: true, source: 'tools/analyze-prismatic.mjs',
      rules: [report.candidateRule],
    };
    const file = path.join(ROOT, 'server', 'prismatic-rules.local.json');
    fs.writeFileSync(file, JSON.stringify(out, null, 2) + '\n', 'utf8');
    console.log('wrote ' + file);
  } else if (report.candidateRule) {
    console.log('candidate rule (not written; re-run with --write-rule after verifying in game):');
    console.log(JSON.stringify(report.candidateRule));
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((error) => { console.error('error: ' + error.message); process.exitCode = 1; });
}

