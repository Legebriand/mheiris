#!/usr/bin/env node
// Offline generator: builds server/data/creature-info.json and local creature
// icons from entity-cfg.json + cached migu-assistant data/icons and cached
// Gameta pages. Pure offline; never opens network sockets.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CACHE = path.join(HERE, 'source-cache');
const MIGU_DIR = path.join(CACHE, 'migu');
const GAMETA_DIR = path.join(CACHE, 'gameta');
const PETIT_DIR = path.join(CACHE, 'petit-pro');

function readJson(p, fallback = null) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

const entityCfg = readJson(path.join(ROOT, 'server', 'data', 'entity-cfg.json'), {});
const id2cn = readJson(path.join(MIGU_DIR, 'id2cn.json'), {});
const rarities = readJson(path.join(MIGU_DIR, 'rarities.json'), {});
const codex = readJson(path.join(MIGU_DIR, 'codex.json'), []);

const codexByPy = {};
for (const c of codex) {
  const py = String(c.py || c.id || '').toLowerCase();
  if (py) codexByPy[py] = c;
}
const knownPys = new Set(Object.keys(id2cn).map((s) => s.toLowerCase()).concat(Object.keys(codexByPy)));


function parseCsvRows(text) {
  const rows = []; let row = []; let cur = ''; let inQ = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i += 1; } else inQ = false; }
      else cur += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ',') { row.push(cur); cur = ''; }
    else if (ch === '\n') { row.push(cur); cur = ''; rows.push(row); row = []; }
    else if (ch !== '\r') cur += ch;
  }
  if (cur.length || row.length) { row.push(cur); rows.push(row); }
  return rows.filter((r) => r.length > 1 || (r[0] && r[0].trim()));
}

// petit-pro resource/creatures.csv: authoritative species name + colour + rank
// for the 317 fish/insect/shore creatures (data compiled by that project from
// Tooltip.GG / GameNavi; see THIRD-PARTY-NOTICES.md).
const petitRows = {};
try {
  const csvPath = path.join(PETIT_DIR, 'creatures.csv');
  if (fs.existsSync(csvPath)) {
    const rows = parseCsvRows(fs.readFileSync(csvPath, 'utf8'));
    const header = rows.shift().map((h) => h.replace(/^\uFEFF/, '').trim());
    const col = (name) => header.indexOf(name);
    const iId = col('id'), iZh = col('nameZh'), iEn = col('nameEn'), iRarity = col('rarity');
    const iRank = col('qualityRank'), iColor = col('color'), iKind = col('kind');
    const colors = { white: 'white', green: 'green', purple: 'purple', gold: 'gold' };
    for (const r of rows) {
      const id = String(r[iId] || '').trim();
      if (!/^\d+$/.test(id)) continue;
      const color = colors[String(r[iColor] || '').trim().toLowerCase()] || null;
      const rank = Number(String(r[iRank] || '').trim());
      petitRows[id] = {
        id, nameZh: String(r[iZh] || '').trim() || null,
        nameEn: String(r[iEn] || '').trim() || null,
        rarity: String(r[iRarity] || '').trim() || null,
        qualityRank: Number.isFinite(rank) ? rank : null,
        color, kind: String(r[iKind] || '').trim() || null,
      };
    }
  }
} catch { /* petit-pro table optional */ }

const RANK_MAP = { '白': 'white', '绿': 'green', '紫': 'purple', '金': 'gold' };
const Q_MAP = { 'q-grey': 'white', 'q-green': 'green', 'q-purple': 'purple', 'q-gold': 'gold' };

// Bridge A: exact pinyin segment after category token in numeric icon filename.
const iconDir = path.join(MIGU_DIR, 'icons', 'Texture2D');
const exactCandidates = {};
if (fs.existsSync(iconDir)) {
  for (const fn of fs.readdirSync(iconDir)) {
    if (!fn.endsWith('.png')) continue;
    const stem = fn.slice(0, -4);
    const parts = stem.split('_');
    if (!/^\d+$/.test(parts[0])) continue;
    const cid = parts[0];
    let catIdx = -1;
    for (let i = 0; i < parts.length; i += 1) {
      if (/^\d+[A-Za-z]+$/.test(parts[i])) catIdx = i;
    }
    if (catIdx < 0) continue;
    const tail = parts.slice(catIdx + 1);
    while (tail.length && (tail[tail.length - 1] === 's' || tail[tail.length - 1] === 'l' || /^lod\d*$/.test(tail[tail.length - 1]))) tail.pop();
    let chosen = null;
    for (let k = tail.length; k >= 1; k -= 1) {
      const cand = tail.slice(0, k).join('_').toLowerCase();
      if (knownPys.has(cand)) { chosen = cand; break; }
    }
    if (!chosen) continue;
    const rec = codexByPy[chosen] || {};
    const nameZh = id2cn[chosen] || rec.name || '';
    const codexRank = (rec.rank && RANK_MAP[rec.rank]) ? rec.rank : ((rarities[chosen] && RANK_MAP[rarities[chosen]]) ? rarities[chosen] : null);
    const item = { py: chosen, nameZh, speciesRarity: codexRank ? RANK_MAP[codexRank] : null, iconFile: fn, rec };
    (exactCandidates[cid] || (exactCandidates[cid] = [])).push(item);
  }
}

// Bridge B: Gameta cached zh-hans category pages (slug -> Chinese name, q class).
const slugInfo = {};
if (fs.existsSync(GAMETA_DIR)) {
  for (const fn of fs.readdirSync(GAMETA_DIR)) {
    if (!fn.startsWith('zh-hans__') || !fn.endsWith('.html')) continue;
    const html = fs.readFileSync(path.join(GAMETA_DIR, fn), 'utf8');
    const re = /<a href="\/petit-planet\/zh-hans\/[^/]+\/([a-z0-9-]+)\/" class="ctil">([\s\S]*?)<\/a>/g;
    for (const m of html.matchAll(re)) {
      const slug = m[1];
      const inner = m[2];
      const qm = inner.match(/class="ftile\s+([a-z-]+)"/);
      const nm = inner.match(/<span class="fname">([^<]+)<\/span>/);
      const q = qm ? qm[1] : '?';
      const nameZh = nm ? nm[1].trim() : '';
      if (!nameZh) continue;
      const prev = slugInfo[slug];
      slugInfo[slug] = {
        slug,
        nameZh,
        speciesRarity: Q_MAP[q] || null,
        slugConflict: prev ? (prev.slugConflict || prev.nameZh !== nameZh) : false,
      };
    }
  }
}

const slugify = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const enSlugOwners = {};
for (const [cid, rows] of Object.entries(entityCfg)) {
  const en = rows[0] ? rows[0][0] : '';
  const s = slugify(en);
  if (!s) continue;
  (enSlugOwners[s] || (enSlugOwners[s] = new Set())).add(cid);
}

const info = {};
const conflicts = [];
const unmatchedCreatureCids = [];
const stats = {
  bridgeAOnly: 0, bridgeBOnly: 0, bothAgree: 0,
  nameConflictKeptA: 0, rarityConflictNull: 0,
  unmatchedCreatureCids: 0, totalWithAnyNameZh: 0, totalConfigIds: Object.keys(entityCfg).length,
  petitProRows: 0, petitNamesApplied: 0, petitRarityFixed: 0, petitRarityOverrides: 0, petitExtraIds: 0,
};

for (const [cid, rows] of Object.entries(entityCfg)) {
  const enName = rows[0] ? rows[0][0] : '';
  const kinds = [...new Set(rows.map((r) => r[3]).filter(Boolean))];
  const slug = slugify(enName);
  const b = (slug in slugInfo && !slugInfo[slug].slugConflict && enSlugOwners[slug].size === 1) ? slugInfo[slug] : null;
  const uniqA = [];
  const seenKey = new Set();
  for (const x of (exactCandidates[cid] || [])) {
    const k = x.py + '|' + x.nameZh + '|' + x.speciesRarity;
    if (!seenKey.has(k)) { seenKey.add(k); uniqA.push(x); }
  }
  const a = uniqA.length === 1 ? uniqA[0] : null;

  let nameZh = null, speciesRarity = null, py = null, iconRel = null, raritySource = null, nameSource = null;
  const altNames = [];
  const reasons = [];

  if (a) {
    py = a.py;
    nameZh = a.nameZh || null;
    nameSource = 'icon-pinyin';
    if (a.iconFile) {
      const srcIcon = path.join(iconDir, a.iconFile);
      const dstIcon = path.join(ROOT, 'server', 'web', 'icons', 'creatures', cid + '.png');
      try { fs.mkdirSync(path.dirname(dstIcon), { recursive: true }); fs.copyFileSync(srcIcon, dstIcon); iconRel = 'icons/creatures/' + cid + '.png'; } catch { /* ignore */ }
    }
    const aRar = a.speciesRarity;
    const bRar = b ? b.speciesRarity : null;
    if (b && b.nameZh && b.nameZh !== nameZh) altNames.push(b.nameZh);
    if (aRar && bRar && aRar !== bRar) {
      speciesRarity = null;
      raritySource = 'conflict';
      stats.rarityConflictNull += 1;
      reasons.push('rarity conflict A=' + aRar + ' B=' + bRar);
    } else if (aRar || bRar) {
      speciesRarity = aRar || bRar;
      raritySource = aRar ? 'migu-table' : 'gameta-tile';
    }
    if (b && b.nameZh === nameZh && speciesRarity !== null) stats.bothAgree += 1;
    else stats.bridgeAOnly += 1;
    if (b && b.nameZh !== nameZh) {
      stats.nameConflictKeptA += 1;
      reasons.push('name A=' + a.nameZh + ' B=' + b.nameZh + ' kept A');
    }
    if (reasons.length) conflicts.push({ cid, enName, py, nameA: a.nameZh, nameB: b ? b.nameZh : null, rarity: speciesRarity, reasons });
  } else if (b) {
    nameZh = b.nameZh;
    nameSource = 'gameta-slug';
    speciesRarity = b.speciesRarity;
    raritySource = b.speciesRarity ? 'gameta-tile' : null;
    stats.bridgeBOnly += 1;
  } else {
    if (kinds.length) unmatchedCreatureCids.push(cid);
  }

  let rarity = null, qualityRank = null;
  const pr = petitRows[cid];
  if (pr) {
    stats.petitProRows += 1;
    if (pr.nameZh) {
      if (nameZh && pr.nameZh !== nameZh) altNames.push(nameZh);
      if (nameZh !== pr.nameZh) {
        nameZh = pr.nameZh;
        nameSource = nameSource ? nameSource + '+petit-pro' : 'petit-pro';
        stats.petitNamesApplied += 1;
      }
    }
    if (pr.color) {
      if (speciesRarity === null) {
        stats.petitRarityFixed += 1;
        if (raritySource === 'conflict') stats.rarityConflictNull = Math.max(0, stats.rarityConflictNull - 1);
      } else if (speciesRarity !== pr.color) {
        stats.petitRarityOverrides += 1;
        conflicts.push({ cid, enName, note: 'rarity overridden by petit-pro', previous: speciesRarity, petitPro: pr.color });
      }
      speciesRarity = pr.color;
      raritySource = 'petit-pro';
      stats.rarityConflictNull = Math.max(0, stats.rarityConflictNull);
    }
    rarity = pr.rarity || null;
    qualityRank = pr.qualityRank;
  }

  const codexRec = py && codexByPy[py] ? codexByPy[py] : null;
  const out = {
    nameZh, nameEn: enName, py,
    kind: kinds[0] || (codexRec && codexRec.kind) || '',
    speciesRarity, speciesRaritySource: raritySource, icon: iconRel,
  };
  if (rarity) out.rarity = rarity;
  if (qualityRank !== null && qualityRank !== undefined) out.qualityRank = qualityRank;
  const cleanAlts = [...new Set(altNames)].filter((n) => n && n !== nameZh);
  if (cleanAlts.length) out.altNames = cleanAlts;
  if (nameSource) out.nameSource = nameSource;
  if (codexRec) {
    out.codex = {
      region: codexRec.region || null, place: codexRec.place || null,
      season: codexRec.season || null, time: codexRec.time || null,
      weather: codexRec.weather || null, group: codexRec.group || null,
    };
  }
  info[cid] = out;
  if (nameZh) stats.totalWithAnyNameZh += 1;
}
for (const [cid, pr] of Object.entries(petitRows)) {
  if (info[cid]) continue;
  stats.petitExtraIds += 1;
  const out = { nameZh: pr.nameZh || null, nameEn: pr.nameEn || '', py: null, kind: pr.kind || '', speciesRarity: pr.color || null, speciesRaritySource: pr.color ? 'petit-pro' : null, icon: null };
  if (pr.rarity) out.rarity = pr.rarity;
  if (pr.qualityRank !== null && pr.qualityRank !== undefined) out.qualityRank = pr.qualityRank;
  info[cid] = out;
  if (out.nameZh) stats.totalWithAnyNameZh += 1;
}
stats.petitCsvRows = Object.keys(petitRows).length;
stats.unmatchedCreatureCids = unmatchedCreatureCids.length;

const outDir = path.join(ROOT, 'server', 'data');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'creature-info.json'), JSON.stringify(info, null, 1) + '\n', 'utf8');
fs.writeFileSync(path.join(outDir, 'creature-info-build-report.json'), JSON.stringify({
  generatedAt: new Date().toISOString(), stats, conflicts, unmatchedCreatureCids,
}, null, 2) + '\n', 'utf8');

console.log(JSON.stringify({ ok: true, stats }, null, 2));
