// Offline replay: feed a relay --dump JSONL file through the decoder without
// starting WinDivert, the relay, or any browser. Used to validate protocol
// changes, creature info / rarity fields, and prismatic field candidates.
import fs from 'node:fs';
import { createDecoder } from './decoder.js';

export async function replayDump({ file, keyFile, key, key2, verbose = false, log = () => {}, collectEntitySamples = false, entitySampleLimit, overridesFile, prismaticRulesFile }) {
  const options = {
    verbose,
    log,
    stateFile: null,
    starterFile: null,
    collectEntitySamples,
  };
  if (keyFile !== undefined) options.keyFile = keyFile;
  if (key) options.key = key;
  if (key2) options.key2 = key2;
  if (entitySampleLimit !== undefined) options.entitySampleLimit = entitySampleLimit;
  if (overridesFile !== undefined) options.overridesFile = overridesFile;
  if (prismaticRulesFile !== undefined) options.prismaticRulesFile = prismaticRulesFile;
  const dec = createDecoder(options);
  let packets = 0;
  let lines = 0;
  let bad = 0;
  const text = fs.readFileSync(file, 'utf8');
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    lines += 1;
    let rec;
    try { rec = JSON.parse(line); } catch { bad += 1; continue; }
    const payload = Buffer.from(String(rec.data || ''), 'base64');
    if (!payload.length) continue;
    const info = { src: rec.src, sport: rec.sport, dst: rec.dst, dport: rec.dport, payload, family: 'udp4' };
    if (rec.dir === 'c2s') dec.onClientPacket(info);
    else if (rec.dir === 's2c') dec.onServerPacket(info);
    else { bad += 1; continue; }
    packets += 1;
  }
  const snapshot = dec.snapshot();
  const creatures = dec.getCreatures();
  return { lines, packets, bad, snapshot, creatures, decoder: dec };
}

export function formatReplaySummary(result) {
  const s = result.snapshot || {};
  const lines = [];
  lines.push('replay: ' + result.packets + ' packets (' + result.lines + ' lines, ' + result.bad + ' bad)');
  lines.push('gameFrames=' + (s.gameFrames || 0) + ' kcpMessages=' + (s.kcpMessages || 0) + ' keyReady=' + (s.keyReady === true ? 'yes' : 'no') + ' opaque=' + (s.opaqueSync || 0) + ' decodeErrors=' + (s.decodeErrors || 0));
  lines.push('creatures=' + result.creatures.length);
  for (const c of result.creatures.slice(0, 50)) {
    const name = c.displayName || c.name || ('#' + c.configId);
    const pos = c.x !== null && c.x !== undefined ? ' (' + Number(c.x).toFixed(1) + ', ' + Number(c.z).toFixed(1) + ')' : '';
    const stars = c.sizeStar ? ' star=' + '★'.repeat(c.sizeStar) : '';
    lines.push('  ' + name + ' cfg=' + c.configId + ' rarity=' + (c.speciesRarity || 'unknown') + stars + ' prismatic=' + (c.prismatic === null ? 'unknown' : String(c.prismatic)) + ' guid=' + c.guid + pos);
  }
  return lines.join('\n');
}
