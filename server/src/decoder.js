// Game traffic decoder: KCP -> frame -> protobuf, feeding the relay status
// counters, the local map page and the auto capture / auto eat features.
//
// Wire format recovered from GameAssembly.dll:
//   F0DEC767047ED33D.B4770E924BF877E8  (parse frame from span)
//   BD61BA4E647DFE93.E84417B4782BA310  (parse frame head)
//
//   offset 0   u16le  0x6745              head magic ("45 67")
//   offset 2   u16be  cmdId
//   offset 4   u16be  headLen
//   offset 6   u32be  bodyLen
//   offset 10  head    Proto.PacketHead (protobuf), headLen bytes
//   +headLen   body    proto message for cmdId, bodyLen bytes
//   last 2     u16le  0xab89              end magic ("89 AB")
//
// Total frame size = 12 + headLen + bodyLen.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { KcpStream } from './kcp.js';
import { decodeMessage, summarize } from './proto.js';
import { parseDeep, pfield, pfields, numOf, readTransform, readVarintBig, varintBigOf } from './deep.js';
import { buildFrame, buildHead, pbVarint, pbMessage, pbBytes, writeVarint } from './proto-build.js';

const HEREDIR = path.dirname(fileURLToPath(import.meta.url));

// Config id -> [[name, entityType, objectType, kind], ...] extracted from the
// game's ExcelData/EntityCfg.json (see tools/gen-entity-cfg.mjs). Kind is one
// of fish / insect / shore / shell / archpor for creature entities.
let ENTITY_CFG = {};
try {
  ENTITY_CFG = JSON.parse(fs.readFileSync(path.join(HEREDIR, '..', 'data', 'entity-cfg.json'), 'utf8'));
} catch { /* creature names unavailable */ }

// Cmd id -> proto message name ("MapPlayAttackReq" ...) extracted from the
// game's assembly (see decomp cmd-map.json). Used to label packets on the
// dashboard instead of showing bare command numbers.
let CMD_NAMES = {};
try {
  CMD_NAMES = JSON.parse(fs.readFileSync(path.join(HEREDIR, '..', 'data', 'cmd-names.json'), 'utf8'));
} catch { /* command names unavailable */ }

// Static creature table generated offline from entity-cfg + migu-assistant +
// Gameta (see tools/build-creature-tables.mjs): configId -> { nameZh, nameEn,
// speciesRarity (white/green/purple/gold or null), icon, codex }.
let CREATURE_INFO = {};
try {
  CREATURE_INFO = JSON.parse(fs.readFileSync(path.join(HEREDIR, '..', 'data', 'creature-info.json'), 'utf8'));
} catch { /* creature info unavailable */ }
const BOOTSTRAP_KEY_FILE = path.join(HEREDIR, '..', 'data', 'xor-bootstrap-key.bin');
function starFromSizeScale(scale) {
  if (typeof scale !== 'number' || !Number.isFinite(scale) || scale <= 0) return null;
  if (scale <= 3.0) return 1;
  if (scale <= 52.0) return 2;
  return 3;
}
const CATCH_TOOL_BY_KIND = { fish: 160, insect: 236, shore: 520 };
const CATCH_AUX_DEFAULT = { x: 889, y: 441, dir: 1 };
const OVERRIDES_FILE = path.join(HEREDIR, '..', 'entity-overrides.local.json');
const PRISMATIC_RULES_FILE = path.join(HEREDIR, '..', 'prismatic-rules.local.json');
function readJsonWithMtime(file, prev) {
  try {
    const st = fs.statSync(file);
    if (prev && prev.mtimeMs === st.mtimeMs) return prev;
    return { mtimeMs: st.mtimeMs, data: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch {
    return { mtimeMs: 0, data: null };
  }
}
export function cmdName(id) {
  return CMD_NAMES[String(id)] || null;
}

function resolveEntityCfg(configId, entityType) {
  const rows = ENTITY_CFG[configId];
  if (!rows || !rows.length) return null;
  let pick = rows.find((r) => r[1] === entityType);
  if (!pick) pick = rows.find((r) => r[3]) || rows[0];
  const named = rows.find((r) => r[3]);
  return {
    name: pick[0] || (named && named[0]) || '',
    type: pick[1],
    objectType: pick[2],
    kind: pick[3] || (named && named[3]) || '',
  };
}

// The game XORs every logical message with a static byte[] table
// (BE7C37901D88AE7B.B51DEDA5CCFF639D: data[i] ^= arr[i % arr.Length]),
// restarting at index 0 for each message.
function loadKeyFile(file) {
  try {
    const key = fs.readFileSync(file);
    return key && key.length ? key : null;
  } catch {
    return null;
  }
}

export function xorKeystream(buf, key) {
  if (!key || !key.length) return buf;
  const out = Buffer.allocUnsafe(buf.length);
  const n = key.length;
  for (let i = 0; i < buf.length; i += 1) out[i] = buf[i] ^ key[i % n];
  return out;
}

export const FRAME_HEAD_MAGIC = 0x6745;
export const FRAME_END_MAGIC = 0xab89;
export const FRAME_MIN_SIZE = 12;

// Proto.PacketHead field numbers (from its generated InternalWriteTo /
// InternalMergeFrom in GameAssembly.dll; names from the il2cpp dump).
export const PACKET_HEAD_FIELDS = {
  1: 'packetId', 2: 'rpcId', 3: 'clientSequenceId', 5: 'enetIsReliable',
  6: 'sentMs', 11: 'userId', 12: 'userIp', 13: 'userSessionId',
  21: 'recvTimeMs', 22: 'rpcBeginTimeMs', 24: 'senderAppId', 25: 'senderLoad',
  26: 'spanContextStr', 31: 'sourceService', 32: 'targetService',
  34: 'isSetGameThread', 35: 'gameThreadIndex', 36: 'dispatchId', 37: 'worldId',
};

export function parseFrame(buf) {
  if (!buf || buf.length < FRAME_MIN_SIZE) return null;
  if (buf.readUInt16LE(0) !== FRAME_HEAD_MAGIC) return null;
  const cmdId = buf.readUInt16BE(2);
  const headLen = buf.readUInt16BE(4);
  const bodyLen = buf.readUInt32BE(6);
  const total = 12 + headLen + bodyLen;
  if (bodyLen > 0x200000 || total !== buf.length) return null;
  if (buf.readUInt16LE(10 + headLen + bodyLen) !== FRAME_END_MAGIC) return null;
  return {
    cmdId,
    headLen,
    bodyLen,
    head: buf.subarray(10, 10 + headLen),
    body: buf.subarray(10 + headLen, 10 + headLen + bodyLen),
  };
}

// Find a frame inside a message that might have a small padding/prefix.
export function findFrame(buf) {
  const direct = parseFrame(buf);
  if (direct) return direct;
  for (let i = 2; i + FRAME_MIN_SIZE <= buf.length && i <= 16; i += 1) {
    const frame = parseFrame(buf.subarray(i));
    if (frame) return frame;
  }
  return null;
}

export function decodeHead(head) {
  const fields = decodeMessage(head);
  if (!fields) return null;
  const named = {};
  for (const entry of fields) {
    const name = PACKET_HEAD_FIELDS[entry.f] || `f${entry.f}`;
    named[name] = entry.s !== undefined ? entry.s
      : entry.m ? entry.m
        : entry.w === 5 ? (entry.f32 && Math.abs(entry.f32) > 1e-6 && Math.abs(entry.f32) < 1e9 ? entry.f32 : entry.v)
          : entry.w === 1 ? entry.d
            : entry.v;
  }
  return named;
}

// Split a protobuf body into its raw field chunks: [{ f, raw(Buffer) }].
function rawFields(buf) {
  const out = [];
  let pos = 0;
  while (pos < buf.length) {
    const start = pos;
    let v = 0, s = 1, c, n = 0;
    do {
      if (pos >= buf.length || n++ > 9) return out;
      c = buf[pos++];
      v += (c & 0x7f) * s;
      s *= 128;
    } while (c & 0x80);
    const f = Math.floor(v / 8);
    const w = v % 8;
    if (w === 0) {
      do {
        if (pos >= buf.length || n++ > 9) return out;
        c = buf[pos++];
      } while (c & 0x80);
    } else if (w === 5) pos += 4;
    else if (w === 1) pos += 8;
    else if (w === 2) {
      let len = 0, s2 = 1;
      do {
        if (pos >= buf.length || n++ > 9) return out;
        c = buf[pos++];
        len += (c & 0x7f) * s2;
        s2 *= 128;
      } while (c & 0x80);
      pos += len;
    } else break;
    if (pos > buf.length) break;
    out.push({ f, raw: buf.subarray(start, pos) });
  }
  return out;
}

// Seed capture template: the field shape of a MapPlayAttackReq (cmd 125), with
// no account data in it. playGUID (1), the target objGUID (3) and the swing
// origin (14) are rebuilt from live state on every attack, so only the layout
// is reused here. The values below are placeholders. This keeps auto capture
// working when the saved template is missing or was poisoned by an AoE gather
// swing.
const SEED_CAPTURE_TEMPLATE = Object.freeze([
  { f: 1, raw: '0801' },                  // player playGUID  (replaced live)
  { f: 2, raw: '108801' },                // mode
  { f: 3, raw: '1801' },                  // target objGUID  (replaced live)
  { f: 11, raw: '5801' },                 // action flag
  { f: 14, raw: '720808d70610a0031801' }, // swing origin    (replaced live)
]);

function seedCaptureTemplate() {
  return SEED_CAPTURE_TEMPLATE.map((e) => ({ f: e.f, raw: Buffer.from(e.raw, 'hex') }));
}

// A real capture MapPlayAttackReq (cmd 125) carries the player's playGUID (1),
// the target objGUID (3) and at least one posInList Pos entry (14). Other tool
// swings share cmd 125 but omit posInList, so never let them overwrite the
// capture template.
function isValidCaptureTemplate(fields) {
  if (!Array.isArray(fields) || !fields.length) return false;
  let hasPlay = false, hasObj = false, hasPos = false, hasMode = false;
  let posCount = 0, f14Count = 0, f15Count = 0;
  for (const e of fields) {
    if (!e) continue;
    const raw = Buffer.isBuffer(e.raw) ? e.raw : Buffer.from(String(e.raw || ''), 'hex');
    if (raw.length < 2) continue;
    if (e.f === 1 && raw[0] === 0x08) hasPlay = true;
    else if (e.f === 3 && raw[0] === 0x18) hasObj = true;
    else if (e.f === 2) hasMode = true;
    else if (e.f === 14) f14Count += 1;
    else if (e.f === 15) f15Count += 1;
    if (e.f === 14 && raw[0] === 0x72 && raw.length >= 4) { hasPos = true; posCount += 1; }
  }
  // A capture is single-target: one posInList entry, plus the f2 mode field.
  if (f15Count > 0) return false;
  if (f14Count !== 1 || posCount !== 1) return false;
  return hasPlay && hasObj && hasPos && hasMode;
}

const SEMANTIC_CMDS = new Set([
  5001, 5012, 5015, 5017, 5018, 10327, 10328, 920, 150, 8967, 10337, 108, 4329, 4314, 4318,
  4589, 4590, 125, 124, 34, 364, 1670, 3403, 1630, 1631, 1634, 3931,
]);

function emptySemantic() {
  return {
    sceneId: null,
    phase2Ready: false,
    creatures: 0,
    sceneResets: 0,
    opaqueSync: 0,
    staminaPoints: null,
    staminaLimit: null,
    staminaSource: 'none',
  };
}

// The standard behaviour of the tool, taken from the loop that was verified
// working live on 2026-12-28: catch continuously, reload the scene when it runs
// out, eat before stamina is gone, and keep the learned dish stocked while
// preferring Catch of the Day. A fresh profile and `defaults` both use this.
// Hard minimum gap between two capture requests (cmd 125). A deliberate floor:
// the tool never attacks faster than this, whatever the governor or a saved
// setting asks for.
const CAPTURE_MIN_GAP_MS = 500;

const DEFAULT_LOOP = Object.freeze({
  captureEnabled: true,
  captureGapMs: CAPTURE_MIN_GAP_MS, // hard floor between capture requests
  eatEnabled: true,
  eatThresholdPct: 15,
  cookEnabled: true,
  cookReserve: 3,
  reloadMode: 'rapid',    // 'rapid' (fast same-scene resync) | 'refresh' | 'off'
  refreshDelayMs: 2000,
});

function emptyAutoCapture() {
  return {
    enabled: false, // automation is opt-in: never start capture automatically
    intervalMs: DEFAULT_LOOP.captureGapMs, // user's start gap; the governor can go below it
    paceMs: 0,            // last rate-limit backoff (display)
    running: true,
    captured: 0,
    failed: 0,
    attempts: 0,
    rateLimited: 0,
    currentTarget: null,
    lastError: null,
    nextAt: 0,
    // Adaptive max-speed governor: no artificial ceiling on speed or pipeline.
    // Clean captures accelerate aggressively (gap halves toward 0, depth +1
    // every 2 captures); a server rate limit slows the controller in proportion
    // to the current rate and immediately shrinks the pipeline.
    governorMs: 0,
    lastSentAt: 0,        // wall clock of the last attack request (hard spacing)
    minGapMs: 0,
    maxGapMs: Number.MAX_SAFE_INTEGER,
    governorFloorMs: 0,
    capturesSinceLimit: 0,
    depth: 3,             // allowed attacks in flight (pipelining)
    maxDepth: Number.MAX_SAFE_INTEGER,
    successStreak: 0,
    cleanSinceBackoff: 0,
    lastLimitAt: 0,       // rate-limit episode guard (bursts count once)
    templateRejects: 0,   // consecutive non-rate-limit 124 rejections
    templateStale: false, // stops attacks until a manual catch relearns the template
    pendings: new Map(),  // guid -> pending request (multiple may be in flight)
    pending: null,        // latest pending (status/tests)
    acks: [],             // FIFO [{ guid, configId, name, rpcId, at }] accepted, reward pending
    lastAcked: null,      // most recent acked attack (status)
    capturedGuids: new Set(),
    skipPrismatic: true,            // never auto/manual capture confirmed prismatic creatures
    unknownPrismaticPolicy: 'catch', // 'catch' | 'skip' for prismatic === null
    skipSpecialShadow: false,        // optional preset: skip kind === 'specialshadow'
  };
}

function emptyAutoEat() {
  return {
    enabled: false, // automation is opt-in
    fed: 0,
    attempts: 0,
    food: null,
    lastError: null,
    nextAt: 0,
    pendingUntil: 0,
    pendingGuid: null,
    preparedGuid: null,
    preparedAt: 0,
    lastRejectAt: 0,
    quickbarAckAt: 0, // Date.now() of the last successful 3933 slot-0 confirm
    quickbarRetries: 0,
    eatRetries: 0, // 601 re-set-slot retries for the current attempt
    // Eat before stamina hits zero.
    thresholdPct: DEFAULT_LOOP.eatThresholdPct,
    threshold: null,
  };
}

function emptyAutoCook() {
  return {
    enabled: false, // automation is opt-in
    intervalMs: 1200,
    attempts: 0,
    completed: 0,
    failures: 0,
    cmd: null, // learned c2s cook request command id (3935 CookFinishBatchReq)
    responseCmd: null, // learned s2c cook response command id (3936 CookFinishBatchRsp)
    mode: 'batch', // 'batch' = CookFinishBatchReq, 'single' = legacy CookFinishReq
    wireStyle: 'grouped', // batch f2 groups contain repeated f1 GuidCountPair
    recipeId: null,
    stoveGuid: null,
    sceneId: null, // scene where the manual stove cook happened
    stovePos: null, // { x, y, z } of the learned stove entity when known
    isFreeMode: false,
    hadFreeModeField: false,
    groups: [], // [[{ guid, configId, count }]] one ingredient list per cooked portion
    ingredients: [], // flattened [{ guid, configId, count }] for status/allocation
    outputConfigId: null, // cooked food item config learned from the cook response
    outputCount: 0,
    templateHex: null,
    learnedAt: 0,
    learnedFrom: null,
    lastError: null,
    lastResultAt: 0,
    lastResponseAt: 0,
    lastRetcode: null,
    nextAt: 0,
    pendingAt: 0,
    pendingUntil: 0,
    pending: null,
    reserve: DEFAULT_LOOP.cookReserve, // portions of each dish to keep stocked
    lastShortOn: null, // ingredient that limited the last batch, if any
    recipes: new Map(), // recipeId -> learned cook recipe (multi-dish auto cook)
  };
}

function emptyAutoGather() {
  return {
    enabled: false,
    drops: true,     // real floor drops (pickup-flagged entities)
    shells: true,    // beach shells / beachcombing
    trees: true,     // trees / wood nodes (cmd 992)
    plants: true,    // flowers / crops (learned command; 3601 fallback)
    minerals: true,  // ore deposits (cmd 992)
    chests: false,   // chests (cmd 992) - off by default
    rangeM: 25,      // only gather within this distance of the player (0 = unlimited)
    swingMs: 280,    // chop-swing cadence for cmd 992 multi-hit nodes
    paceMs: 0,       // adaptive rate-limit backoff
    attempts: 0,
    picked: 0,
    chopped: 0,
    harvested: 0,
    failed: 0,
    pending: null,
    nextAt: 0,
    lastCategory: null,
    lastError: null,
    // Actions learned from the real client, keyed by category. Each entry is a
    // list of exact bodies (best/newest first) with an interaction signature,
    // so one rejected checkValue/slot variant never becomes a dead end.
    actions: new Map(),
    verbatim: new Map(), // guid -> exact 992 bodyHex (highest-confidence replay)
    learn: { category: null, at: 0, done: null, error: null },
  };
}

function emptyAutoWater() {
  return {
    enabled: false,
    rangeM: 8,        // gather splash targets around the player
    batch: 10,        // max targets per watering-can request
    intervalMs: 350,
    attempts: 0,
    watered: 0,
    failed: 0,
    pending: null,
    nextAt: 0,
    lastError: null,
    learnedAt: 0,
    itemGuid: null,
    itemNum: 1,
    itemF3: 2, // UseItemReq field 3 (observed value 2 for watering can; not sceneId)
    templateHex: null,
    wateredGuids: new Map(), // guid -> at (optimistic, corrected by 5018)
  };
}

// Gather request command ids the decoder learns from the real client.
const GATHER_CMDS = new Set([943, 990, 3601, 992, 348]);

export function createDecoder(options = {}) {
  const log = options.log || (() => {});
  const onFrame = options.onFrame || null;
  const onInject = options.onInject || null; // (frameBuffer) => void (queued to c2s)
  const verbose = options.verbose === true;
  let key = options.key || (options.keyFile === null ? null
    : loadKeyFile(options.keyFile || path.join(HEREDIR, '..', 'keys-key1.bin')));
  let key2 = options.key2 ? Buffer.from(options.key2) : null;
  let keyFlag = options.keyFlag !== undefined ? options.keyFlag : null;
  const bootstrapKey = options.bootstrapKey ? Buffer.from(options.bootstrapKey)
    : (options.bootstrapKeyFile === null ? null : loadKeyFile(options.bootstrapKeyFile || BOOTSTRAP_KEY_FILE));
  let derivedKey = null; // session key K0 learned from cmd 102 field 25
  let activeKeyC2S = key;
  let activeKeyS2C = key;
  let framesWithKey = 0;
  let keyFailures = 0;
  let keyReady = false;
  const KEY_READY_MIN_FRAMES = 5;
  const KEY_FAILURE_LIMIT = 3;
  const overridesFile = options.overridesFile === undefined ? OVERRIDES_FILE : options.overridesFile;
  const rulesFile = options.prismaticRulesFile === undefined ? PRISMATIC_RULES_FILE : options.prismaticRulesFile;
  let overridesCache = { mtimeMs: -1, data: null };
  let rulesCache = { mtimeMs: -1, data: null };
  let lastLocalTablesCheck = 0;
  const refreshLocalTables = (force = false) => {
    const nowMs = Date.now();
    if (!force && nowMs - lastLocalTablesCheck < 2000) return;
    lastLocalTablesCheck = nowMs;
    if (overridesFile) overridesCache = readJsonWithMtime(overridesFile, overridesCache);
    if (rulesFile) rulesCache = readJsonWithMtime(rulesFile, rulesCache);
  };
  refreshLocalTables(true);
  const creatureOverrideOf = (configId) => {
    const d = overridesCache.data;
    if (!d || typeof d !== 'object') return null;
    const key = String(configId);
    const ov = d[key] || (d.creatures && d.creatures[key]) || null;
    return ov && typeof ov === 'object' ? ov : null;
  };
  const prismaticRulesState = () => {
    const d = rulesCache.data;
    if (!d || typeof d !== 'object') return { enabled: false, validated: false, rules: [] };
    const rules = Array.isArray(d.rules) ? d.rules.filter((r) => r && Number.isInteger(Number(r.field))) : [];
    const enabled = d.enabled === true && d.validated === true && rules.length > 0;
    return { enabled, validated: d.validated === true, rules, source: d.source || null };
  };
  const matchPrismaticRule = (m, rule) => {
    const entry = pfield(m, Number(rule.field));
    if (rule.present === true) return !!entry;
    if (rule.present === false) return !entry;
    if (!entry) return false;
    const v = numOf(entry, null);
    if (rule.equals !== undefined) return v === Number(rule.equals);
    if (rule.nonzero === true) return Number(v || 0) !== 0;
    if (rule.notEquals !== undefined) return Number(v || 0) !== Number(rule.notEquals);
    return false;
  };
  const prismaticOf = (configId, m) => {
    const ov = creatureOverrideOf(configId);
    if (ov && typeof ov.prismatic === 'boolean') return { value: ov.prismatic, source: 'override' };
    const rules = prismaticRulesState();
    if (rules.enabled) {
      for (const rule of rules.rules) {
        if (matchPrismaticRule(m, rule)) return { value: true, source: 'rule' };
      }
      return { value: false, source: 'rule' };
    }
    return { value: null, source: null };
  };
  const entitySampleBuf = options.collectEntitySamples ? [] : null;
  const entitySampleLimit = Number.isFinite(options.entitySampleLimit) ? options.entitySampleLimit : 20000;
  const recordEntitySample = (m, guid, configId) => {
    if (!entitySampleBuf || entitySampleBuf.length >= entitySampleLimit) return;
    const fields = (m || []).map((e) => ({
      f: e.f, w: e.w, v: e.v, f32: e.f32, d: e.d, len: e.len,
      raw: e.raw ? (Buffer.from(e.raw).toString('hex').slice(0, 128) + ':' + e.raw.length) : undefined,
    }));
    entitySampleBuf.push({ guid: String(guid), configId, at: Date.now(), fields });
  };
  const streams = {
    c2s: new KcpStream('c2s'),
    s2c: new KcpStream('s2c'),
  };
  const semantic = emptySemantic();
  const counters = {
    gameFrames: 0,
    kcpPackets: 0,
    kcpMessages: 0,
    kcpPending: 0,
    kcpResyncs: 0,
    kcpAckSkips: 0,
    flows: 0,
    ...semantic,
    commands: {},
    decodeErrors: 0,
    unhandledCommands: {},
  };
  const recentFrames = [];
  const commandSchemas = new Map(); // cmdId -> decode(body) => partial semantic update

  // ---- debug mode ----------------------------------------------------
  const debugInfo = {
    enabled: false,
    tracePackets: false,
    seq: 0,
    maxLogs: 1000,
    logs: [],
    dropped: 0,
    decisions: {
      autoCapture: { at: 0, reason: 'idle', detail: '' },
      autoEat: { at: 0, reason: 'idle', detail: '' },
      autoCook: { at: 0, reason: 'idle', detail: '' },
      autoGather: { at: 0, reason: 'idle', detail: '' },
      autoWater: { at: 0, reason: 'idle', detail: '' },
      rapidSync: { at: 0, reason: 'idle', detail: '' },
      autoRefresh: { at: 0, reason: 'idle', detail: '' },
    },
  };
  function dlog(cat, msg, data, level = 'debug') {
    if (!debugInfo.enabled) return;
    const entry = { at: Date.now(), seq: ++debugInfo.seq, cat, level, msg };
    if (data !== undefined) entry.data = data;
    debugInfo.logs.push(entry);
    if (debugInfo.logs.length > debugInfo.maxLogs) {
      debugInfo.logs.splice(0, debugInfo.logs.length - debugInfo.maxLogs);
      debugInfo.dropped += 1;
    }
  }
  function ddecision(kind, reason, detail = '') {
    const cur = debugInfo.decisions[kind];
    if (cur && cur.reason === reason) {
      cur.at = Date.now();
      cur.detail = detail;
      return;
    }
    debugInfo.decisions[kind] = { at: Date.now(), reason, detail };
    dlog('tick', `${kind}: ${reason}${detail ? ' - ' + detail : ''}`, { kind, reason, detail });
  }

  // ---- semantic extraction -------------------------------------------
  const entities = new Map(); // entityId -> { id, x, y, z, yaw, kind, uid, name, lastSeen }
  const creatures = new Map(); // guid -> { guid, configId, type, name, kind, x, y, z, yaw, plane, lastSeen }
  let playerUid = null;
  let playerName = null;
  let playerPos = null;
  let playerEntityId = null;
  let playerGuid = null;
  let sceneEntities = 0;
  // Best-effort cache of the extracted session state so restarting the relay
  // mid-game doesn't lose creatures/templates (the game only sends cmd 5001
  // when it enters a scene).
  const STATE_FILE = options.stateFile === undefined
    ? path.join(HEREDIR, '..', 'state-cache.json')
    : options.stateFile;
  let stateDirty = false;
  let lastStateSave = 0;

  const autoCapture = emptyAutoCapture();
  const autoEat = emptyAutoEat();
  const autoCook = emptyAutoCook();
  const removedBagGuids = new Set();
  let eatCmd = 1619;
  let eatTemplate = Buffer.from('080110011802', 'hex'); // field 1 (item GUID) is replaced on every send; refreshed from each real eat
  // Bag inventory learned from s2c cmd 1631 (PlayerBagDataChangeNotify):
  // each operation carries an Item record where f1=configId, f2=itemGUID, f4=count (0/omitted = removed).
  const itemBag = new Map(); // guid string -> { guid, configId, count, at, bagType?, managerType? }
  const quickFoodSlots = new Map(); // slot index -> { guid, at } (s2c cmd 3931 FoodQuickBarNotify

  const badFoodUntil = new Map(); // guid -> ms; rejected with retcode 601, skip for a while
  let attackTemplate = seedCaptureTemplate(); // raw field chunks of a real c2s cmd 125
  let attackTemplateSeeded = true;  // true until a real in-game capture replaces it
  let attackTemplateAt = 0;
  // Scene refresh: cmd 902 enters the small "home/visit" scene, then a second
  // cmd 902 returns to the creature scene; the server answers each with cmd 5001
  // and sends a fresh creature spawn list on the return.
  const refreshBodies = new Map(); // sceneId -> cmd 902 body that enters it
  refreshBodies.set(10030, Buffer.from('08a44e10adc604', 'hex'));
  refreshBodies.set(10000040, Buffer.from('08a54e10b1c704', 'hex'));
  let lastCreatureSceneId = null;
  let auxSceneId = 10030;
  let lastObserved902 = null; // { body: Buffer, at: ms }
  // Fast travel: every cmd 902 the real client sends is remembered
  // (pointId + pointGuid + body + the scene it led to), so the dashboard can
  // replay it with one click. Labels are user-assigned and persisted.
  const fastTravel = {
    points: new Map(), // pointId -> { pointId, pointGuid, label, sceneId, count, lastAt, bodyHex }
    lastPointId: null, // most recent observed 902 pointId (for 5001 pairing)
    lastPointAt: 0,
  };
  // Scene load handshake: 5001 -> client 5002/5021/5014 -> s2c 5015. Do not
  // inject anything while this is in flight or the client can stall loading.
  let sceneLoading = false;
  let sceneLoadingSince = 0;
  let sceneReadyAt = 0;
  let sceneLoadSeq = 0; // increments on every fresh 5001 scene data payload
  // Mid-scene startup helper: if the tool starts while the game is already in
  // a scene, the game may not send 5001 again until it changes scene. Once
  // traffic is flowing and still no scene was seen, ask the server for a fresh
  // same-scene 5001 with cmd 5026 (a few short retries).
  let lastGamePacketAt = 0;
  let autoBootstrapAt = 0;
  let autoBootstrapTries = 0;
  // Stealth same-scene resync (cmd 5026): we keep the fresh 5001 for the
  // decoder/radar/capture, do NOT forward it to the game client (so no loading
  // screen), and complete the 5002/5021/5014 handshake to the server ourselves.
  let sceneBaseFields = { f1: 0, f2: 0, uid: 0 };
  let sceneSyncPendingAt = 0;
  let stealthHide = false;
  let stealthHideAt = 0;
  let suppressServerPacket = false;
  let allowInjectDuringSceneLoad = false;
  const sceneLoadBusy = (now = Date.now()) => {
    if (!sceneLoading) return false;
    if (now - sceneLoadingSince >= 4000) { sceneLoading = false; return false; }
    return true;
  };
  const autoRefresh = {
    // Optional: a hidden always-on scene reloader is surprising and can fight
    // the player for control. Users can enable it from the Automation card.
    enabled: false,
    // 'resync' re-enters the current scene (no scene switch); 'switch' uses the
    // 10030 aux-scene round-trip. Resync automatically falls back to switch when
    // the current scene's 902 body has not been learned yet.
    mode: 'resync',
    delayMs: 2000, // how long the scene must stay empty before refreshing
    phase: 'idle', // idle | waiting_resync | waiting_enter | settle_enter | waiting_return
    phaseAt: 0,
    emptySince: 0,
    emptyRefreshes: 0, // consecutive completed refreshes that found no creatures
    paused: false,     // stop reloading an unchanged, empty scene
    nextAt: 0,
    lastAt: 0,
    attempts: 0,
    completed: 0,
    failures: 0,
    lastError: null,
    targetScene: null,
    resyncSeq: 0,
    resyncFailedAt: 0,
  };
  // Rapid 5001 sync: keep replaying the current scene's cmd 902 body so the
  // server sends fresh SelfEnterSceneNotify (5001) payloads as fast as the
  // scene handshake allows, without switching scenes. New creatures are
  // captured immediately after each 5001 list is ready.
  // Minimum time between two full scene reloads in rapid sync mode. Capture
  // itself stays unrestricted; only the reload is paced.
  const RAPID_SYNC_MIN_RELOAD_MS = 1500;

  // rapid sync and auto-refresh drive the SAME scene reload. Keep one owner at a
  // time so saved state can never claim "refresh on, rapid off" while the engine
  // is actually running rapid and has already switched refresh off.
  const reloadMode = () => (rapidSync.enabled ? 'rapid'
    : (autoRefresh.enabled ? 'refresh' : 'off'));

  const applyReloadMode = (mode) => {
    const want = (mode === 'rapid' || mode === 'refresh' || mode === 'off') ? mode : 'rapid';
    rapidSync.enabled = want === 'rapid';
    autoRefresh.enabled = want === 'refresh';
    if (want !== 'rapid') {
      rapidSync.waitingSeq = 0;
      rapidSync.waitingAt = 0;
    }
    if (want !== 'refresh') {
      autoRefresh.phase = 'idle';
      autoRefresh.emptySince = 0;
      autoRefresh.targetScene = null;
    }
    return want;
  };
  // After this many consecutive empty reloads, start backing off the reload gap.
  const RAPID_SYNC_EMPTY_BACKOFF_AFTER = 3;
  const rapidSync = {
    enabled: false,
    intervalMs: 0,
    nextAt: 0,
    lastAt: 0,
    sent: 0,
    completed: 0,
    failures: 0,
    emptyRuns: 0,   // consecutive reloads that came back with no creatures
    waitingSeq: 0,
    waitingAt: 0,
    lastError: null,
  };
  const attempted = new Map();    // guid -> last attempt ms
  const ghostStrikes = new Map();  // guid -> consecutive unanswered capture attempts
  // ---- auto gather ----
  // Gatherable scene entities (trees, ore, flowers, floor drops) tracked in
  // parallel to creatures; they arrive through the same 5001/5018 entity
  // lists and cmd 909 drop notifications.
  const gatherNodes = new Map();  // guid -> node record
  const gatherAttempted = new Map(); // guid -> last gather attempt ms
  const gatherLog = [];           // recent gather outcomes for the dashboard
  const pushGatherLog = (entry) => {
    gatherLog.push({ at: Date.now(), ...entry });
    if (gatherLog.length > 120) gatherLog.shift();
  };
  const autoGather = emptyAutoGather();
  const autoWater = emptyAutoWater();
  let headState = { clientSequenceId: 0, rpcId: 0 };
  const eventLog = [];            // small ring of recent auto-capture / eat events
  const captureLog = [];          // recent capture outcomes shown in the dashboard
  const pushCaptureLog = (entry) => {
    captureLog.push({ at: Date.now(), ...entry });
    if (captureLog.length > 160) captureLog.shift();
  };
  function clearStealth(reason = '') {
    if (!stealthHide && !sceneSyncPendingAt) return;
    stealthHide = false;
    stealthHideAt = 0;
    sceneSyncPendingAt = 0;
    suppressServerPacket = false;
    dlog('sync', `stealth cleared${reason ? ' (' + reason + ')' : ''}`);
  }
  const pushEvent = (type, message) => {
    eventLog.push({ at: Date.now(), type, message });
    if (eventLog.length > 40) eventLog.shift();
    dlog(type, message);
    if (verbose) log(`[decoder] ${type}: ${message}`);
  };

  function sceneDiagnostics() {
    const now = Date.now();
    const issues = [];
    const add = (level, code, msg) => issues.push({ level, code, msg });
    const scene = semantic.sceneId;
    const target = lastCreatureSceneId;
    const pendingAge = autoCapture.pending ? now - autoCapture.pending.at : null;
    if (stealthHide && now - stealthHideAt > 6000) {
      add('error', 'stealth_stuck', `stealth hide is stuck for ${now - stealthHideAt}ms; scene packets may be swallowed`);
    }
    if (stealthHide && !rapidSync.enabled && !rapidSync.waitingAt && autoRefresh.phase !== 'waiting_resync') {
      add('warn', 'stealth_orphan', 'stealth hide is active without an active resync/rapid sync');
    }
    if (rapidSync.enabled && rapidSync.waitingAt && now - rapidSync.waitingAt > 3500) {
      add('error', 'rapid_wait_timeout', `rapid sync waiting ${now - rapidSync.waitingAt}ms for fresh 5001`);
    }
    if (rapidSync.enabled && autoCapture.pending && pendingAge !== null && pendingAge > 1500) {
      add('warn', 'capture_stalled', `capture ${autoCapture.pending.name || autoCapture.pending.guid} pending ${pendingAge}ms blocks rapid sync`);
    }
    if (!rapidSync.enabled && autoRefresh.enabled && !autoCapture.enabled) {
      add('warn', 'refresh_needs_capture', 'auto refresh is enabled but auto capture is off; auto refresh will never fire');
    }
    if (!rapidSync.enabled && autoRefresh.enabled && autoRefresh.phase === 'waiting_resync'
        && now - autoRefresh.phaseAt > 7000) {
      add('error', 'resync_timeout', `waiting_resync for ${now - autoRefresh.phaseAt}ms`);
    }
    if (target === null) {
      add('warn', 'no_target_scene', 'target scene not learned yet (needs a 5001 with >= 5 creatures)');
    }
    if (scene !== null && scene !== undefined && !refreshBodies.has(scene)) {
      add('warn', 'no_scene_body', `no cmd 902 body learned for current scene ${scene} (switch/round-trip fallback unavailable)`);
    }
    if (target !== null && target !== scene && scene !== null && !refreshBodies.has(target)) {
      add('warn', 'no_return_body', `no return cmd 902 body learned for target scene ${target}`);
    }
    if (autoRefresh.mode === 'switch' && autoRefresh.enabled && !rapidSync.enabled) {
      const aux = [...refreshBodies.keys()].find((id) => id !== target);
      if (aux === undefined) add('warn', 'no_aux_scene', 'switch mode needs a second known scene (e.g. 10030)');
    }
    if (sceneLoadBusy(now)) {
      add('info', 'scene_loading', `scene load handshake busy since ${now - sceneLoadingSince}ms`);
    }
    if (creatures.size > 0 && autoCapture.enabled && pendingAge !== null && pendingAge > 1200) {
      add('warn', 'pending_no_ack', `no 124/1670 confirmation after ${pendingAge}ms (waiting timeout)`);
    }
    const noPos = [...creatures.values()].filter((c) => c.x === null || c.z === null).length;
    if (noPos > 0) add('info', 'creatures_without_pos', `${noPos}/${creatures.size} creatures have no x/z position and cannot be captured`);
    if (autoRefresh.enabled && !rapidSync.enabled && autoRefresh.phase === 'waiting_resync'
        && scene === target && scene !== null) {
      add('info', 'resync_waiting_seq', `waiting_resync seq=${autoRefresh.resyncSeq} current=${sceneLoadSeq}`);
    }
    if (rapidSync.enabled && rapidSync.waitingAt) {
      add('info', 'rapid_waiting_seq', `rapid waiting seq=${rapidSync.waitingSeq} current=${sceneLoadSeq}`);
    }
    return {
      at: now,
      scene,
      targetScene: target,
      auxSceneId,
      phase: autoRefresh.phase,
      sceneLoadSeq,
      sceneLoading: sceneLoadBusy(now),
      stealthHide,
      stealthAgeMs: stealthHide ? now - stealthHideAt : 0,
      rapidWaiting: !!rapidSync.waitingAt,
      rapidWaitAgeMs: rapidSync.waitingAt ? now - rapidSync.waitingAt : 0,
      capturePending: autoCapture.pending
        ? { name: autoCapture.pending.name, guid: autoCapture.pending.guid, ageMs: pendingAge, rpcId: autoCapture.pending.rpcId }
        : null,
      creatures: creatures.size,
      creaturesWithPos: creatures.size - noPos,
      knownScenes: [...refreshBodies.keys()],
      hasAttackTemplate: !!attackTemplate,
      hasEatTemplate: eatCmd !== null,
      bagItems: itemBag.size,
      quickFoodSlots: quickFoodSlots.size,
      issues,
    };
  }

  const setPlayerUid = (uid) => {
    if (uid === null || uid === undefined) return;
    playerUid = uid;
    counters.playerUid = uid;
    for (const e of entities.values()) {
      if (e.uid === uid) {
        playerEntityId = e.id;
        if (e.x !== null) playerPos = { x: e.x, y: e.y, z: e.z };
      }
    }
  };

  const upsertEntity = (id, patch) => {
    if (id === null || id === undefined) return null;
    const key = String(id);
    let e = entities.get(key);
    if (!e) {
      e = { id: key, x: null, y: null, z: null, yaw: null, kind: null, uid: null, name: null, lastSeen: 0 };
      entities.set(key, e);
    }
    if (patch) {
      for (const [k, v] of Object.entries(patch)) {
        if (v !== undefined && v !== null) e[k] = v;
      }
    }
    e.lastSeen = Date.now();
    if (e.uid !== null && playerUid !== null && e.uid === playerUid) {
      playerEntityId = e.id;
      if (e.x !== null) playerPos = { x: e.x, y: e.y, z: e.z };
    }
    // creature entities are keyed by the same guid/id: keep their position fresh
    const cr = creatures.get(e.id);
    if (cr && e.x !== null && e.z !== null) {
      cr.x = e.x;
      cr.y = e.y !== null ? e.y : cr.y;
      cr.z = e.z;
      if (e.yaw !== null) cr.yaw = e.yaw;
      cr.lastSeen = e.lastSeen;
    }
    return e;
  };

  const applyTransform = (fields, id, extra = null) => {
    const tr = readTransform(fields);
    if (!tr) return;
    const patch = { x: tr.pos.x, y: tr.pos.y, z: tr.pos.z };
    if (tr.yaw !== null) patch.yaw = tr.yaw;
    const e = upsertEntity(id, { ...patch, ...(extra || {}) });
    if (id !== null && playerEntityId !== null && String(id) === playerEntityId && e) {
      playerPos = { x: e.x, y: e.y, z: e.z };
    }
  };

  const readEntityRecord = (recFields) => {
    const id = numOf(pfield(recFields, 1));
    const kind = numOf(pfield(recFields, 2));
    const patch = {};
    if (kind !== null) patch.kind = kind;
    const trHost = pfield(recFields, 6);
    if (trHost && trHost.m) applyTransform(trHost.m, id, patch);
    else if (id !== null) upsertEntity(id, patch);
  };

  const applyEntitySync = (fields) => {
    if (!fields) return;
    const id = numOf(pfield(fields, 1));
    const f3 = pfield(fields, 3);
    let uid = null;
    if (f3 && f3.m) uid = numOf(pfield(f3.m, 3));
    const f11 = pfield(fields, 11);
    const patch = {};
    if (uid !== null) patch.uid = uid;
    if (f11 && f11.m) applyTransform(f11.m, id, patch);
    else if (id !== null) upsertEntity(id, patch);
  };

  const registerNames = (fields) => {
    if (!fields) return;
    for (const e of fields) {
      if (!e.m) continue;
      const txt = e.m.find((x) => x.txt && x.txt.length >= 1);
      const idEntry = e.m.find((x) => x.w === 0 && x.v > 1e9);
      if (txt && idEntry) {
        const ent = upsertEntity(idEntry.v, { name: txt.txt });
        if (playerUid !== null && ent && ent.uid === playerUid) playerName = txt.txt;
      }
      registerNames(e.m);
    }
  };

  // ---- cmd 5001 SelfEnterSceneNotify -> SceneAllData -----------------
  // body = "ZSTD" + zstd frame -> zstd decompress -> SelfEnterSceneNotify {
  //   f1 SceneAllData { f1 base, f2 player { f1 PlayerSyncData }, f3 comps,
  //                     f5 SceneEntityData { repeated f1 EntityData dataList } }
  //   }
  // EntityData: f1 guid, f2 entityType, f3 configId, f4 location
  //   location: f100 { f1 { f1:x f2:y f3:z } f2 { f2:yaw } }  (world)
  //          or f101 { f1:x100, f2:z100, f3:dir }             (placement grid)
  const readLocation = (f4) => {
    if (!f4 || !f4.m) return null;
    const world = pfield(f4.m, 100);
    if (world && world.m) {
      const tr = readTransform([{ f: 100, w: 2, m: world.m }]);
      if (tr && tr.pos) return { x: tr.pos.x, y: tr.pos.y, z: tr.pos.z, yaw: tr.yaw, plane: null };
    }
    const plane = pfield(f4.m, 101);
    if (plane && plane.m) {
      const px = numOf(pfield(plane.m, 1), 0);
      const pz = numOf(pfield(plane.m, 2), 0);
      const dir = numOf(pfield(plane.m, 3), 0);
      if (typeof px === 'number' && typeof pz === 'number') {
        return { x: px / 100, y: 0, z: pz / 100, yaw: null, plane: { x: px, y: pz, dir: dir || 0 } };
      }
    }
    return null;
  };

  // Build a creature record from one EntityData message (cmd 5001 scene
  // entity list and cmd 5018 live entity-create notify share this layout).
  const creatureFromEntityData = (m) => {
    const guid = numOf(pfield(m, 1));
    const type = numOf(pfield(m, 2));
    const configId = numOf(pfield(m, 3));
    if (guid === null || configId === null) return null;
    const cfg = resolveEntityCfg(configId, type);
    const kind = cfg ? cfg.kind : '';
    if (!kind || kind === 'shell') return null; // creature entities only; shells are skipped
    const info = CREATURE_INFO[String(configId)] || null;
    const ov = creatureOverrideOf(configId);
    const nameZh = (ov && typeof ov.nameZh === 'string' && ov.nameZh.trim()) ? ov.nameZh.trim()
      : (info && info.nameZh ? info.nameZh : null);
    const speciesRarity = (ov && ov.speciesRarity !== undefined)
      ? (ov.speciesRarity || null)
      : (info && info.speciesRarity ? info.speciesRarity : null);
    const prism = prismaticOf(configId, m);
    recordEntitySample(m, guid, configId);
    const sizeEntry = pfield(m, 20);
    const sizeScale = sizeEntry && typeof sizeEntry.d === 'number' && Number.isFinite(sizeEntry.d) ? Number(sizeEntry.d.toFixed(4)) : null;
    const sizeStar = starFromSizeScale(sizeScale);
    const pos = readLocation(pfield(m, 4));
    return {
      guid: String(guid),
      configId,
      type,
      name: cfg.name,
      nameZh,
      py: info && info.py ? info.py : null,
      displayName: nameZh || cfg.name,
      speciesRarity,
      rarity: info && info.rarity ? info.rarity : null,
      qualityRank: info && info.qualityRank !== undefined ? info.qualityRank : null,
      sizeScale,
      sizeStar,
      icon: info && info.icon ? info.icon : null,
      prismatic: prism.value,
      prismaticSource: prism.source,
      codex: info && info.codex ? info.codex : null,
      kind,
      x: pos ? pos.x : null,
      y: pos ? pos.y : 0,
      z: pos ? pos.z : null,
      yaw: pos ? pos.yaw : null,
      plane: pos ? pos.plane : null,
      lastSeen: Date.now(),
    };
  };

  // Classify a scene entity into an auto-gather category. Type 101 alone is
  // far too broad (furniture and decor are type 101 too), so floor items must
  // also be pickup-flagged or carry a drop payload.
  const GATHER_CATEGORY_BY_TYPE = {
    1: 'tree', 8: 'tree',        // trees / wood nodes (type 8 without flowerInfo)
    15: 'mineral',               // Stone / Iron / Quartz / Goldflux deposits
    3: 'plant', 5: 'plant', 27: 'plant', 32: 'plant', 69: 'plant',
    73: 'plant', 74: 'plant', 75: 'plant', 76: 'plant', 77: 'plant',
    44: 'chest', 17: 'mound',
  };
  const SHELL_NAME_RE = /shell|conch|clam|cockle|scallop|oyster|whelk|snail|starfish|urchin/i;
  const gatherCategoryOf = (type, kind, m) => {
    if (!m) return null;
    const pickup = !!pfield(m, 21);
    const dropItem = !!pfield(m, 44);
    const droppedByPlayer = !!pfield(m, 45);
    const sourceType = numOf(pfield(m, 73), 0);
    const flowerInfo = pfield(m, 64);
    const cfg = resolveEntityCfg(numOf(pfield(m, 3)), type);
    const shellName = !!(cfg && SHELL_NAME_RE.test(cfg.name || ''));
    if (flowerInfo && flowerInfo.m) return 'plant';
    // Placed furniture/decor is also type 101 and often isAllowedPickup, so
    // the pickup flag alone is NOT enough: true loot carries a drop payload,
    // was dropped by a player, or has a drop source type (909 overrides this).
    if (dropItem || droppedByPlayer || sourceType === 2 || sourceType === 15) {
      return shellName ? 'shell' : 'drop';
    }
    if (pickup && shellName) return 'shell';
    if (kind === 'shell') return 'shell';
    return GATHER_CATEGORY_BY_TYPE[type] || null;
  };

  // Build a gather-node record from one EntityData message (same layout as
  // creatureFromEntityData; trees/ores/plants/drops have empty creature kinds).
  const gatherNodeFromEntityData = (m, forceCategory = null) => {
    const guid = varintBigOf(pfield(m, 1));
    const type = numOf(pfield(m, 2));
    const configId = numOf(pfield(m, 3));
    if (guid === null || type === null || configId === null) return null;
    const cfg = resolveEntityCfg(configId, type);
    const kind = cfg ? cfg.kind : '';
    const category = gatherCategoryOf(type, kind, m) || forceCategory;
    if (!category) return null;
    const pos = readLocation(pfield(m, 4));
    const fi = pfield(m, 64);
    const fiFields = fi && fi.m ? fi.m : null;
    const flower = fiFields ? {
      harvested: numOf(pfield(fiFields, 1), 0) !== 0,
      watered: numOf(pfield(fiFields, 2), 0) !== 0,
    } : null;
    return {
      guid: guid.toString(),
      configId,
      type,
      name: cfg ? cfg.name : ('#' + configId),
      category,
      x: pos ? pos.x : null,
      y: pos ? pos.y : 0,
      z: pos ? pos.z : null,
      addedAt: Date.now(),
      sourceGuid: null,
      pickup: !!pfield(m, 21),
      dropItem: !!pfield(m, 44),
      droppedByPlayer: !!pfield(m, 45),
      sourceType: numOf(pfield(m, 73), 0),
      flower,
    };
  };

  const trackGatherNode = (node) => {
    if (!node) return false;
    const prev = gatherNodes.get(node.guid);
    if (prev) {
      // Flower state notifications may carry only the flag; do not let an
      // update without flowerInfo erase known water/harvest state.
      const flower = node.flower || prev.flower || null;
      gatherNodes.set(node.guid, { ...prev, ...node, flower, addedAt: prev.addedAt });
      // Server says this flower needs water again: let the next splash retry
      // immediately even if we optimistically marked it watered seconds ago.
      if (flower && flower.watered === false) autoWater.wateredGuids.delete(node.guid);
    } else {
      gatherNodes.set(node.guid, node);
    }
    return !prev;
  };

  // cmd 5018 s2c EntityDataNotify: f1 = EntityData for one newly spawned or
  // updated entity. Creatures appear here the moment the server spawns them.
  const applyEntityCreateNotify = (body, mergeExisting = false) => {
    const root = parseDeep(body);
    let added = 0;
    let touched = 0;
    for (const wrap of pfields(root, 1)) {
      if (!wrap.m) continue;
      const rec = creatureFromEntityData(wrap.m);
      if (!rec) continue;
      const prev = creatures.get(rec.guid);
      const isNew = !prev;
      if (prev && mergeExisting) {
        for (const key of Object.keys(rec)) {
          if (rec[key] === null || rec[key] === undefined) rec[key] = prev[key];
        }
        rec.lastSeen = Date.now();
      }
      creatures.set(rec.guid, rec);
      touched += 1;
      if (isNew) added += 1;
    }
    // Gatherable entities (trees / ores / plants / floor drops) share the
    // same notify; track them for auto gather.
    for (const wrap of pfields(root, 1)) {
      if (!wrap.m) continue;
      if (trackGatherNode(gatherNodeFromEntityData(wrap.m))) stateDirty = true;
    }
    if (added > 0) stateDirty = true;
    return { added, touched };
  };

  // cmd 5017 s2c EntityRemoveNotify: f1 packed repeated uint64 guids.
  const applyEntityRemoveNotify = (body) => {
    const root = parseDeep(body);
    let removed = 0;
    for (const field of pfields(root, 1)) {
      if (!field.raw || !field.raw.length) continue;
      let pos = 0;
      while (pos < field.raw.length) {
        const v = readVarintBig(field.raw, pos);
        if (!v) break;
        pos = v.pos;
        const guid = v.value.toString();
        if (removeCreature(guid)) removed += 1;
        // A creature that disappears while we have an attack in flight (or
        // just acked) is a real capture; credit it for governor/statistics.
        const capPend = autoCapture.pendings.get(guid);
        if (capPend) {
          clearCapturePending(guid);
          pushCaptureAck(capPend);
          checkCaptureConfirmed(capPend.configId, capPend);
        } else {
          const ackIdx = autoCapture.acks.findIndex((a) => a.guid === guid);
          if (ackIdx >= 0) checkCaptureConfirmed(autoCapture.acks[ackIdx].configId, autoCapture.acks.splice(ackIdx, 1)[0]);
        }
        if (autoWater.pending && autoWater.pending.guids.includes(guid)) {
          autoWater.pending.guids = autoWater.pending.guids.filter((g) => g !== guid);
          if (!autoWater.pending.guids.length) {
            autoWater.watered += 1;
            autoWater.pending = null;
          }
        }
        // Gather nodes disappear through the same notify: a tree that broke,
        // a drop that was picked up, a plant that was harvested.
        if (gatherNodes.delete(guid)) {
          stateDirty = true;
          const pg = autoGather.pending;
          if (pg && pg.guid === guid) {
            if (pg.cmd === 992) finishGatherPending(pg.category === 'plant' ? 'harvested' : 'chopped');
            else if (pg.cmd === 943) finishGatherPending('picked');
            else if (pg.cmd === 3601) finishGatherPending('harvested');
          }
        }
      }
    }
    if (removed > 0) stateDirty = true;
    return removed;
  };

  const applySceneData = (body) => {
    let dec = body;
    if (body.length > 8 && body.subarray(0, 4).toString('latin1') === 'ZSTD') {
      dec = zlib.zstdDecompressSync(body.subarray(4));
    }
    const root = parseDeep(dec);
    const scene = pfield(root, 1);
    if (!scene || !scene.m) return;
    const f = scene.m;
    let parsedSceneId = null;
    const prevSceneBefore = semantic.sceneId;
    const base = pfield(f, 1);
    if (base && base.m) {
      const sceneId = numOf(pfield(base.m, 3));
      if (sceneId !== null) { semantic.sceneId = sceneId; counters.sceneId = sceneId; parsedSceneId = sceneId; }
      // Handshake bodies (5002/5021/5014) use base f1/f2/f5 (scene type,
      // instance, uid); remember them so hidden resyncs can synthesize them.
      sceneBaseFields = {
        f1: numOf(pfield(base.m, 1), 0) || 0,
        f2: numOf(pfield(base.m, 2), 0) || 0,
        uid: numOf(pfield(base.m, 5), playerUid ?? 0) || 0,
      };
    }
    const playerWrap = pfield(f, 2);
    const pmsg = playerWrap && playerWrap.m ? pfield(playerWrap.m, 1) : null;
    if (pmsg && pmsg.m) {
      const uid = numOf(pfield(pmsg.m, 1));
      if (uid !== null) setPlayerUid(uid);
      const gEntry = pfield(pmsg.m, 2);
      if (gEntry) playerGuid = varintBigOf(gEntry);
      const nm = pfield(pmsg.m, 3);
      if (nm && nm.txt) { playerName = nm.txt; counters.playerName = nm.txt; }
      // PlayerSyncData.location (SceneLocation): f1 -> PosF { f1:x, f2:y, f3:z, f4:ang }
      const loc = pfield(pmsg.m, 4);
      const posMsg = loc && loc.m ? pfield(loc.m, 1) : null;
      if (posMsg && posMsg.m) {
        const px = numOf(pfield(posMsg.m, 1), 0);
        const py = numOf(pfield(posMsg.m, 2), 0);
        const pz = numOf(pfield(posMsg.m, 3), 0);
        if (typeof px === 'number' && typeof pz === 'number') playerPos = { x: px, y: py || 0, z: pz };
      }
    }
    const ed = pfield(f, 5);
    if (ed && ed.m) {
      creatures.clear();
      attempted.clear();       // guids are all new after a full scene rebuild
      ghostStrikes.clear();
      gatherNodes.clear();     // scene resources are rebuilt too
      gatherAttempted.clear();
      autoGather.pending = null;
      autoWater.pending = null;
      let total = 0;
      for (const wrap of ed.m) {
        if (wrap.f !== 1 || !wrap.m) continue;
        const m = wrap.m;
        total += 1;
        const rec = creatureFromEntityData(m);
        if (rec) creatures.set(rec.guid, rec);
        trackGatherNode(gatherNodeFromEntityData(m));
      }
      sceneEntities = total;
      stateDirty = true;
    }
    if (parsedSceneId !== null) {
      // A real user/manual scene change re-arms auto refresh. Do not reset for
      // the aux-scene hops that auto refresh itself is performing.
      const autoRefreshHop = autoRefresh.phase === 'waiting_resync'
        || autoRefresh.phase === 'waiting_enter'
        || autoRefresh.phase === 'settle_enter'
        || autoRefresh.phase === 'waiting_return';
      if (parsedSceneId !== prevSceneBefore && !autoRefreshHop) {
        autoRefresh.emptyRefreshes = 0;
        autoRefresh.paused = false;
        autoRefresh.nextAt = 0;
      }
      // Attach the scene to the fast-travel point that most recently produced
      // a client 902 (independent of the refreshBodies pairing below).
      if (fastTravel.lastPointId !== null && Date.now() - fastTravel.lastPointAt < 15000) {
        const rec = fastTravel.points.get(fastTravel.lastPointId);
        if (rec && rec.sceneId !== parsedSceneId) {
          rec.sceneId = parsedSceneId;
          stateDirty = true;
          dlog('travel', `fast-travel point ${rec.pointId} leads to scene ${parsedSceneId}`);
        }
      }
      if (parsedSceneId !== prevSceneBefore || autoRefresh.phase === 'waiting_resync') {
        if (autoCapture.pending) dlog('capture', `pending capture cleared by 5001 scene ${parsedSceneId}`, { guid: autoCapture.pending.guid });
        clearAllCapturePending();
        autoCapture.capturedGuids.clear();
        autoCapture.currentTarget = null;
      }
      sceneLoading = true;
      sceneLoadingSince = Date.now();
      sceneReadyAt = 0;
      sceneLoadSeq += 1;
      const now = Date.now();
      const hadPendingStealth = sceneSyncPendingAt > 0;
      const hideForStealth = hadPendingStealth && now - sceneSyncPendingAt < 6000;
      sceneSyncPendingAt = 0;
      // Pair a real cmd 902 request with the scene its cmd 5001 loaded, so the
      // refresh pair keeps working on accounts/scenes with different ids.
      // Never pair a hidden resync 5001 (same scene, fake reload) and never
      // map the same 902 body to a second scene (that corrupted refreshBodies
      // and made switch refresh enter the current scene -> 903 retcode 582).
      if (lastObserved902 && Date.now() - lastObserved902.at < 15000) {
        const bodyHex = lastObserved902.body.toString('hex');
        const owner = [...refreshBodies.entries()].find(([id, b]) => id !== parsedSceneId && b.toString('hex') === bodyHex);
        if (hideForStealth) {
          dlog('refresh', `paired 902 body ignored on hidden resync 5001 scene=${parsedSceneId}`);
        } else if (owner) {
          dlog('refresh', `paired 902 body ${bodyHex} already belongs to scene ${owner[0]}; not mapping to ${parsedSceneId}`);
          lastObserved902 = null;
        } else {
          refreshBodies.set(parsedSceneId, Buffer.from(lastObserved902.body));
          dlog('refresh', `learned 902 body for scene ${parsedSceneId}: ${bodyHex}`);
          lastObserved902 = null;
          stateDirty = true;
        }
      }
      const inSwitchPhase = autoRefresh.phase === 'waiting_enter' || autoRefresh.phase === 'settle_enter' || autoRefresh.phase === 'waiting_return';
      const switchingTarget = autoRefresh.targetScene;
      if (inSwitchPhase && switchingTarget !== null && parsedSceneId !== switchingTarget) {
        // 10030 aux scene: never let it overwrite the target scene even if it
        // happens to contain >=5 entities.
        auxSceneId = parsedSceneId;
        stateDirty = true;
      } else if (creatures.size >= 5) {
        lastCreatureSceneId = parsedSceneId;
        stateDirty = true;
      } else if (lastCreatureSceneId !== null && parsedSceneId !== lastCreatureSceneId) {
        auxSceneId = parsedSceneId;
        stateDirty = true;
      }
      dlog('scene', `5001 scene=${parsedSceneId} prev=${prevSceneBefore} entities=${sceneEntities} creatures=${creatures.size} phase=${autoRefresh.phase} seq=${sceneLoadSeq} stealth=${hideForStealth}`, {
        targetScene: lastCreatureSceneId, auxSceneId, sceneLoadSeq, sceneBaseFields,
      });
      if (hadPendingStealth && !hideForStealth) {
        dlog('sync', '5001 arrived too late for pending resync (stealth window expired)', { parsedSceneId });
      }
      if (hideForStealth) {
        stealthHide = true;
        stealthHideAt = now;
        suppressServerPacket = true;
        const b = sceneBaseFields;
        const idx = pbMessage(1, [
          pbVarint(1, b.f1 || 0),
          pbVarint(2, b.f2 || 0),
          pbVarint(3, b.uid || 0),
        ]);
        allowInjectDuringSceneLoad = true;
        try {
          injectCommand(5002, Buffer.concat([pbVarint(1, b.f1 || 0), pbVarint(2, b.f2 || 0)]));
          injectCommand(5021, Buffer.from(idx));
          injectCommand(5014, Buffer.from(idx));
        } finally {
          allowInjectDuringSceneLoad = false;
        }
        pushEvent('sync', `stealth resync: 5001 hidden from client, handshake sent (${b.f1}/${b.f2}/${b.uid})`);
        dlog('sync', `synthetic handshake sent for scene ${parsedSceneId}`, { base: b });
      }
    }
  };

  const removeCreature = (guid) => {
    const key = String(guid);
    ghostStrikes.delete(key);
    if (creatures.delete(key)) {
      attempted.delete(key);
      return true;
    }
    return false;
  };

  const findCreatureByConfig = (configId) => {
    for (const c of creatures.values()) if (c.configId === configId) return c;
    return null;
  };

  const syncCapturePendingView = () => {
    const list = [...autoCapture.pendings.values()];
    autoCapture.pending = list.length ? list[list.length - 1] : null;
    autoCapture.currentTarget = autoCapture.pending ? {
      guid: autoCapture.pending.guid,
      name: autoCapture.pending.name,
      configId: autoCapture.pending.configId,
    } : null;
  };

  const clearCapturePending = (guid) => {
    autoCapture.pendings.delete(String(guid));
    syncCapturePendingView();
  };

  const clearAllCapturePending = () => {
    autoCapture.pendings.clear();
    autoCapture.acks.length = 0;
    autoCapture.lastAcked = null;
    syncCapturePendingView();
  };

  const pushCaptureAck = (pend) => {
    const rec = {
      guid: pend.guid, configId: pend.configId, name: pend.name,
      rpcId: pend.rpcId, at: Date.now(),
    };
    autoCapture.acks.push(rec);
    if (autoCapture.acks.length > 12) autoCapture.acks.shift();
    autoCapture.lastAcked = rec;
  };

  const takeCaptureAck = (configId) => {
    const now = Date.now();
    while (autoCapture.acks.length && now - autoCapture.acks[0].at > 8000) autoCapture.acks.shift();
    let idx = -1;
    if (configId !== null && configId !== undefined) {
      idx = autoCapture.acks.findIndex((a) => a.configId === configId);
    }
    if (idx < 0 && autoCapture.acks.length) idx = 0;
    if (idx < 0) return null;
    return autoCapture.acks.splice(idx, 1)[0];
  };

  const checkCaptureConfirmed = (configId, record = null) => {
    const pend = record || autoCapture.pending;
    if (!pend) return false;
    if (configId !== undefined && configId !== null && configId !== pend.configId) return false;
    if (autoCapture.capturedGuids.has(String(pend.guid))) return false;
    autoCapture.capturedGuids.add(String(pend.guid));
    if (autoCapture.capturedGuids.size > 2000) {
      const oldest = autoCapture.capturedGuids.values().next().value;
      if (oldest !== undefined) autoCapture.capturedGuids.delete(oldest);
    }
    removeCreature(pend.guid);
    clearCapturePending(pend.guid);
    if (autoCapture.lastAcked && autoCapture.lastAcked.guid === pend.guid) autoCapture.lastAcked = null;
    autoCapture.captured += 1;
    autoCapture.cleanSinceBackoff += 1;
    autoCapture.successStreak += 1;
    autoCapture.templateRejects = 0;
    autoCapture.templateStale = false;
    // Every clean capture accelerates: the gap halves toward the learned
    // floor. Below the floor it probes faster every few clean captures (so a
    // previous rate-limit cannot pin the controller forever), and depth grows
    // progressively without any hard ceiling. This avoids re-entering a huge
    // same-tick burst right after one success while still probing for max speed.
    // Do NOT touch nextAt here: it was set at send time, so a fast ack never
    // pushes the next attack back.
    if (autoCapture.governorMs > autoCapture.governorFloorMs) {
      autoCapture.governorMs = Math.max(
        autoCapture.governorFloorMs,
        Math.floor(autoCapture.governorMs * 0.5));
    } else if (autoCapture.successStreak % 3 === 0 && autoCapture.governorFloorMs > CAPTURE_MIN_GAP_MS) {
      // Relaxing the learned floor is allowed, but never below the hard limit.
      autoCapture.governorFloorMs = Math.max(
        CAPTURE_MIN_GAP_MS,
        Math.floor(autoCapture.governorFloorMs * 0.5));
      autoCapture.governorMs = Math.min(autoCapture.governorMs, autoCapture.governorFloorMs);
    }
    if (autoCapture.governorMs < CAPTURE_MIN_GAP_MS) autoCapture.governorMs = CAPTURE_MIN_GAP_MS;
    if (autoCapture.governorFloorMs < CAPTURE_MIN_GAP_MS) autoCapture.governorFloorMs = CAPTURE_MIN_GAP_MS;
    const growEvery = Math.max(2, autoCapture.depth);
    if (autoCapture.successStreak % growEvery === 0) autoCapture.depth += 1;
    autoCapture.capturesSinceLimit = (autoCapture.capturesSinceLimit || 0) + 1;
    // Display-only relaxation of the last backoff; the governor itself walks
    // down via the clean-capture acceleration above.
    autoCapture.paceMs = Math.max(0, (autoCapture.paceMs || 0) - 100);
    stateDirty = true;
    dlog('capture', `confirmed ${pend.name || pend.guid} (cfg ${pend.configId}, rpc ${pend.rpcId})`, { guid: pend.guid, left: creatures.size, governorMs: autoCapture.governorMs, depth: autoCapture.depth });
    pushEvent('capture', `captured ${pend.name || pend.guid} (config ${pend.configId})`);
    pushCaptureLog({ ok: true, status: 'success', name: pend.name || ('#' + pend.guid), guid: pend.guid, configId: pend.configId, rpcId: pend.rpcId, detail: `config ${pend.configId} - rpc ${pend.rpcId}` });
    return true;
  };

  // cmd 1670 ItemOwnedStateNotify: collection ownership snapshot, not proof
  // that our capture request succeeded (it also fires for unrelated spawns).
  const applyOwnedNotify = (body) => {
    // Intentionally not used for capture confirmation; see cmd 364 / 1631.
  };

  // Read an Item message (f1 configId, f2 itemGuid, f4 count).
  const readBagItem = (item, now, bagType = null, managerType = null) => {
    if (!item) return null;
    const cfg = numOf(pfield(item, 1));
    const guidBig = varintBigOf(pfield(item, 2));
    if (cfg === null || guidBig === null) return null;
    const guid = guidBig.toString();
    if (!guid || guid === '0') return null;
    const count = numOf(pfield(item, 4), 0);
    return {
      guid,
      configId: cfg,
      count,
      at: now,
      ...(bagType !== null && bagType !== undefined ? { bagType } : {}),
      ...(managerType !== null && managerType !== undefined ? { managerType } : {}),
    };
  };

  const upsertBagItem = (it) => {
    if (!it) return;
    if (it.count > 0) {
      itemBag.set(it.guid, it);
      badFoodUntil.delete(it.guid);
      removedBagGuids.delete(it.guid);
    } else {
      itemBag.delete(it.guid);
      removedBagGuids.add(it.guid);
    }
  };

  const trimBag = () => {
    if (itemBag.size <= 1200) return;
    const all = [...itemBag.values()].sort((a, b) => (a.at || 0) - (b.at || 0));
    while (all.length > 1000) itemBag.delete(all.shift().guid);
  };

  // Parse a bag-change notification (s2c cmd 1631) and update item inventory.
  // This is incremental: the relay may attach mid-session and only sees items
  // that change afterwards, so callers must not treat it as a full snapshot.
  const trackBagItems = (body) => {
    const root = parseDeep(body);
    const now = Date.now();
    const bagType = numOf(pfield(root, 2), 0);
    const managerType = numOf(pfield(root, 4), 1);
    let changed = false;
    let captureCfg = null;
    let captureAck = null;
    for (const opE of pfields(root, 3)) {
      const op = opE.m;
      if (!op) continue;
      const oper = pfield(op, 1);
      if (!oper || !oper.m) continue;
      const itemE = pfield(oper.m, 1);
      if (!itemE || !itemE.m) continue;
      const it = readBagItem(itemE.m, now, bagType, managerType);
      if (!it) continue;
      upsertBagItem(it);
      if (it.count > 0) {
        if (autoCapture.pending && autoCapture.pending.configId === it.configId) captureCfg = it.configId;
        else if (!captureAck) {
          const ack = autoCapture.acks.find((a) => a.configId === it.configId && Date.now() - a.at < 8000);
          if (ack) { captureAck = ack; captureCfg = it.configId; }
        }
      }
      changed = true;
    }
    trimBag();
    if (changed) {
      syncCookIngredientConfigs();
      if (autoCook.pending) confirmAutoCookFromBag(now);
      if (captureCfg !== null) {
        checkCaptureConfirmed(captureCfg, captureAck);
        try { autoCaptureTick(); } catch (error) { autoCapture.lastError = error.message; }
        try { rapidSyncTick(); } catch (error) { rapidSync.lastError = error.message; }
      }
    }
  };

  // Full-bag notifications differ from 1631: they are snapshots, so entries
  // absent from them are stale and may be removed. Scope clears to the bag
  // manager/type carried by the notification to avoid wiping other bags.
  const trackBagSnapshot = (body, cmd) => {
    const root = parseDeep(body);
    const now = Date.now();
    let changed = false;
    if (cmd === 1630) {
      // SyncPlayerBagNotify: f1 item_manager, f2 bag_info (bagType + the
      // same item manager). This notify has no manager-type field; it is the
      // player's regular bag sync, matching 1631 manager type 1.
      const manager = pfield(root, 1)?.m;
      const bagInfo = pfield(root, 2)?.m;
      if (!bagInfo || !manager) return;
      const bagType = numOf(pfield(bagInfo, 1), 0);
      const managerType = 1;
      for (const [guid, it] of [...itemBag]) {
        if ((it.managerType ?? 1) === managerType && it.bagType !== undefined && it.bagType === bagType) {
          itemBag.delete(guid);
          removedBagGuids.add(guid);
          changed = true;
        }
      }
      for (const ie of pfields(manager, 1)) {
        const it = readBagItem(ie.m, now, bagType, managerType);
        if (it && it.count > 0) { upsertBagItem(it); changed = true; }
      }
    } else {
      // PlayerAllBagsNotify: f1 bag_info_list (PlayerBagInfo), f2 manager_type.
      // Each PlayerBagInfo carries its own ItemManager.
      const managerType = numOf(pfield(root, 2), 1);
      for (const [guid, it] of [...itemBag]) {
        if ((it.managerType ?? 1) === managerType) {
          itemBag.delete(guid);
          removedBagGuids.add(guid);
          changed = true;
        }
      }
      for (const bagE of pfields(root, 1)) {
        const bagInfo = bagE.m;
        if (!bagInfo) continue;
        const bagType = numOf(pfield(bagInfo, 1), 0);
        const manager = pfield(bagInfo, 2)?.m;
        if (!manager) continue;
        for (const ie of pfields(manager, 1)) {
          const it = readBagItem(ie.m, now, bagType, managerType);
          if (it && it.count > 0) { upsertBagItem(it); changed = true; }
        }
      }
    }
    if (!changed) return;
    trimBag();
    syncCookIngredientConfigs();
    if (autoCook.pending) confirmAutoCookFromBag(now);
    dlog('bag', `full bag sync cmd=${cmd} items=${itemBag.size}`, { cmd, items: itemBag.size });
  };

  // ---- auto cook protocol learning -----------------------------------
  // Live game (2026-12 update) cooks with CookFinishBatchReq (c2s 3935):
  //   CookFinishBatchReq: f1 stoveGuid, repeated f2 CookFinishIngredientData
  //     { repeated f1 GuidCountPair { f1 guid, f2 count } },
  //     f3 recipeId, f4 isFreeMode
  //   CookFinishBatchRsp: f1 retcode?, f2 req echo, repeated f3 result
  //     { extraInfo, resultFood { itemConfigId, count } }
  // A batch entry is one cooked portion; the manual cook teaches the exact
  // command id, stove, recipe, ingredient configs and output food config.
  // Older/other builds use legacy CookFinishReq:
  //   repeated f1 { f1 guid, f2 count }, f2 bool, f3 recipeId, f4 stoveGuid
  //   rsp f1 extraInfo, f2 req echo, f3 resultFood, f4 retcode
  function parseCookPairFields(fields) {
    if (!fields || !fields.length) return null;
    let guid = null;
    let count = null;
    for (const e of fields) {
      if (e.f === 1 && e.w === 0 && guid === null) {
        const gb = varintBigOf(e);
        if (gb === null || gb <= 0n) return null;
        guid = gb.toString();
      } else if (e.f === 2 && e.w === 0 && count === null) {
        const v = numOf(e);
        if (!Number.isInteger(v) || v <= 0 || v > 99) return null;
        count = v;
      } else {
        return null;
      }
    }
    if (!guid || count === null) return null;
    return { guid, count };
  }

  function parseCookFinishBatchReqBody(buf) {
    if (!buf || !buf.length || buf.length > 4096) return null;
    const root = parseDeep(buf);
    if (!root || !root.length) return null;
    let stoveGuid = null;
    let recipeId = null;
    let isFreeMode = false;
    let hadFreeModeField = false;
    let wireStyle = null;
    const groups = [];
    for (const e of root) {
      if (e.f === 1 && e.w === 0 && stoveGuid === null) {
        const gb = varintBigOf(e);
        if (gb === null || gb <= 0n) return null;
        stoveGuid = gb.toString();
      } else if (e.f === 2 && e.w === 2 && e.m) {
        // nested CookFinishIngredientData (repeated f1 pairs) or direct pair
        let nestedPairs = [];
        let nestedOk = true;
        for (const se of e.m) {
          if (se.f !== 1 || se.w !== 2) { nestedOk = false; break; }
          const p = parseCookPairFields(se.m);
          if (!p) { nestedOk = false; break; }
          nestedPairs.push(p);
        }
        if (nestedOk && nestedPairs.length) {
          if (wireStyle === 'direct') return null;
          wireStyle = 'grouped';
          groups.push(nestedPairs);
        } else {
          const directPair = parseCookPairFields(e.m);
          if (!directPair) return null;
          if (wireStyle === 'grouped') return null;
          wireStyle = 'direct';
          groups.push([directPair]);
        }
      } else if (e.f === 3 && e.w === 0 && recipeId === null) {
        const v = numOf(e);
        if (!Number.isInteger(v) || v <= 0) return null;
        recipeId = v;
      } else if (e.f === 4 && e.w === 0 && !hadFreeModeField) {
        const v = numOf(e);
        if (v !== 0 && v !== 1) return null;
        isFreeMode = v === 1;
        hadFreeModeField = true;
      } else {
        return null;
      }
    }
    if (!groups.length || recipeId === null || stoveGuid === null) return null;
    const pairs = groups.flat();
    return {
      mode: 'batch', wireStyle: wireStyle || 'grouped',
      groups, pairs, isFreeMode, hadFreeModeField, recipeId, stoveGuid,
    };
  }

  function parseCookFinishReqBody(buf) {
    if (!buf || !buf.length || buf.length > 4096) return null;
    const root = parseDeep(buf);
    if (!root || !root.length) return null;
    const pairs = [];
    let isFreeMode = false;
    let hadFreeModeField = false;
    let recipeId = null;
    let stoveGuid = null;
    for (const e of root) {
      if (e.f === 1) {
        if (e.w !== 2 || !e.m) return null;
        const p = parseCookPairFields(e.m);
        if (!p) return null;
        pairs.push(p);
      } else if (e.f === 2) {
        if (e.w !== 0) return null;
        const v = numOf(e);
        if (v !== 0 && v !== 1) return null;
        isFreeMode = v === 1;
        hadFreeModeField = true;
      } else if (e.f === 3) {
        if (e.w !== 0 || recipeId !== null) return null;
        const v = numOf(e);
        if (!Number.isInteger(v) || v <= 0) return null;
        recipeId = v;
      } else if (e.f === 4) {
        if (e.w !== 0 || stoveGuid !== null) return null;
        const gb = varintBigOf(e);
        if (gb === null || gb <= 0n) return null;
        stoveGuid = gb.toString();
      } else {
        return null;
      }
    }
    if (!pairs.length || recipeId === null || stoveGuid === null) return null;
    return {
      mode: 'single', wireStyle: 'flat',
      groups: [pairs], pairs, isFreeMode, hadFreeModeField, recipeId, stoveGuid,
    };
  }

  // RewardItemData: f1 itemConfigId, f2 count (+ optional nested detail /
  // oneof extras). Keep this strict: CookExtraInfo also carries scalars in the
  // same numeric range (recipeId, starLevel, ...) and must never parse as food.
  function parseRewardItemFields(fields) {
    if (!fields || !fields.length || fields.length > 24) return null;
    const scalars = [];
    for (const e of fields) {
      if (e.w !== 0 || e.m) continue; // optional nested detail / float / fixed fields
      const v = numOf(e);
      if (Number.isInteger(v)) scalars.push({ f: e.f, v });
    }
    if (!scalars.length) return null;
    const f1 = scalars.find((x) => x.f === 1);
    const f2 = scalars.find((x) => x.f === 2);
    if (!f1 || !f2) return null;
    if (f1.v >= 1000 && f1.v <= 100000000 && f2.v >= 1 && f2.v <= 9999) return { configId: f1.v, count: f2.v };
    if (f2.v >= 1000 && f2.v <= 100000000 && f1.v >= 1 && f1.v <= 9999) return { configId: f2.v, count: f1.v };
    return null;
  }

  // CookFinishBatchResult (actual schema): f1 resultFood (RewardItemData),
  // f2 extraInfo (CookExtraInfo). Detect by content so older layouts work too.
  function parseCookBatchResult(fields) {
    if (!fields || !fields.length) return null;
    let extra = null;
    let food = null;
    for (const e of fields) {
      if (e.w !== 2 || !e.m) return null;
      const rf = parseRewardItemFields(e.m);
      if (rf) {
        if (!food) food = rf;
        continue;
      }
      if (!extra) extra = e.m;
    }
    if (!food) return null;
    return { extra, food };
  }

  function parseCookFinishRspBody(buf) {
    if (!buf || !buf.length || buf.length > 4096) return null;
    const root = parseDeep(buf);
    if (!root || !root.length) return null;
    let req = null;
    let retcode = 0;
    let extra = null;
    let food = null;
    const results = [];

    // CookFinishBatchRsp: f1 retcode, f2 req, repeated f3 resultList
    // (each CookFinishBatchResult has f1 resultFood, f2 extraInfo).
    //
    // Fields are resolved BY NUMBER, never by "first thing that looks like a
    // food". The old content-guessing loop took any earlier field carrying
    // (configId, count) as the cooked meal, which wrote the wrong dish onto the
    // recipe (live 2026-12-28: Catch of the Day was recorded as Bamboo Infused
    // Fish Soup, then corrected one packet later).
    const byNum = new Map();
    for (const e of root) {
      if (!byNum.has(e.f)) byNum.set(e.f, []);
      byNum.get(e.f).push(e);
    }

    const ret = byNum.get(1);
    if (ret && ret.length) {
      const v = varintBigOf(ret[0]);
      if (v !== null) retcode = Number(BigInt.asIntN(32, v));
    }

    // Result list. Accept a repeated f3 or a single f3.
    for (const e of byNum.get(3) || []) {
      if (e.w !== 2 || !e.m) continue;
      const res = parseCookBatchResult(e.m);
      if (res && res.food) results.push(res);
    }

    // Echoed request (f2). Try the batch layout first, then the legacy one.
    if (req === null) {
      for (const e of byNum.get(2) || []) {
        if (e.w !== 2) continue;
        const r = parseCookFinishBatchReqBody(e.raw) || parseCookFinishReqBody(e.raw);
        if (r) { req = r; break; }
      }
    }

    // Legacy CookFinishRsp: f2 resultFood directly.
    if (req === null) {
      for (const e of byNum.get(2) || []) {
        if (e.w !== 2 || !e.m) continue;
        const rf = parseRewardItemFields(e.m);
        if (rf) { food = rf; break; }
      }
    }

    // Legacy responses may carry the food on its own number instead.
    if (!results.length && !food && req === null) {
      for (const [fn, list] of byNum) {
        if (fn === 1) continue;
        for (const e of list) {
          if (e.w !== 2 || !e.m) continue;
          const rf = parseRewardItemFields(e.m);
          if (rf) { food = rf; break; }
        }
        if (food) break;
      }
    }

    if (results.length) food = results[0].food || food;
    if (!food && results.length === 0) {
      // No explicit result: keep the legacy behaviour of reading extraInfo, but
      // only after every numbered field has been ruled out as request/result.
      const extras = byNum.get(4) || byNum.get(5) || [];
      if (extras.length) extra = extras[0].m || null;
    }
    if (!req) return null;
    return { req, retcode, extra, food, results, mode: req.mode };
  }

  function syncCookIngredientConfigs() {
    for (const ing of autoCook.ingredients) {
      if (ing.configId !== null && ing.configId !== undefined) continue;
      const it = itemBag.get(ing.guid);
      if (it) ing.configId = it.configId;
    }
    for (const group of autoCook.groups) {
      for (const ing of group) {
        if (ing.configId !== null && ing.configId !== undefined) continue;
        const it = itemBag.get(ing.guid);
        if (it) ing.configId = it.configId;
      }
    }
  }

  function finishAutoCookAttempt(now, ok, detail, consume = false) {
    const pend = autoCook.pending;
    autoCook.pending = null;
    autoCook.pendingAt = 0;
    autoCook.pendingUntil = 0;
    if (ok && consume && pend && Array.isArray(pend.pairs)) {
      // Optimistic bag decrement until the real 1631 notification arrives.
      for (const p of pend.pairs) {
        const it = itemBag.get(p.guid);
        if (!it) continue;
        it.count = Math.max(0, (it.count || 0) - p.count);
        if (it.count <= 0) {
          itemBag.delete(p.guid);
          removedBagGuids.add(p.guid);
        }
      }
      syncCookIngredientConfigs();
    }
    if (ok) {
      autoCook.completed += 1;
      autoCook.lastResultAt = now;
      autoCook.lastError = null;
      autoCook.nextAt = now + Math.max(autoCook.intervalMs, 1500);
      dlog('cook', `cook confirmed (${detail}) recipe=${autoCook.recipeId} total=${autoCook.completed}`, { recipeId: autoCook.recipeId, completed: autoCook.completed, detail });
      pushEvent('cook', `cooked recipe ${autoCook.recipeId} (total ${autoCook.completed})`);
      ddecision('autoCook', 'cook confirmed', detail);
    } else {
      autoCook.failures += 1;
      autoCook.lastError = detail;
      autoCook.nextAt = now + (/retcode 504\b/.test(detail)
        ? Math.max(5000, autoCook.intervalMs)
        : Math.max(1000, autoCook.intervalMs));
      dlog('cook', `cook failed: ${detail}`, { recipeId: autoCook.recipeId, failures: autoCook.failures }, 'warn');
      pushEvent('cook', detail);
      ddecision('autoCook', 'cook failed', detail);
    }
  }

  function confirmAutoCookFromBag(now) {
    const pend = autoCook.pending;
    if (!pend || !pend.before || !Array.isArray(pend.pairs)) return;
    for (const p of pend.pairs) {
      const before = pend.before[p.guid] !== undefined ? pend.before[p.guid] : 0;
      const it = itemBag.get(p.guid);
      const cur = it ? it.count : 0;
      if (cur > before - p.count) return;
    }
    finishAutoCookAttempt(now, true, 'ingredients consumed');
  }

  function learnCookRequestFrame(cmdId, body, parsed, source) {
    const now = Date.now();
    const prev = autoCook.cmd !== null && autoCook.recipeId === parsed.recipeId
      && autoCook.stoveGuid === parsed.stoveGuid && autoCook.cmd === cmdId;
    const sameRecipe = autoCook.recipeId === parsed.recipeId;
    autoCook.cmd = cmdId;
    autoCook.mode = parsed.mode;
    autoCook.wireStyle = parsed.wireStyle;
    autoCook.recipeId = parsed.recipeId;
    autoCook.stoveGuid = parsed.stoveGuid;
    autoCook.sceneId = semantic.sceneId !== null && semantic.sceneId !== undefined ? semantic.sceneId : null;
    {
      const stoveEnt = entities.get(String(parsed.stoveGuid));
      autoCook.stovePos = stoveEnt && typeof stoveEnt.x === 'number' && typeof stoveEnt.z === 'number'
        ? { x: stoveEnt.x, y: stoveEnt.y, z: stoveEnt.z }
        : null;
    }
    autoCook.isFreeMode = parsed.isFreeMode;
    autoCook.hadFreeModeField = parsed.hadFreeModeField;
    autoCook.templateHex = Buffer.from(body).toString('hex');
    autoCook.learnedAt = now;
    autoCook.learnedFrom = source;
    if (!sameRecipe) {
      autoCook.outputConfigId = null;
      autoCook.outputCount = 0;
    }
    const mapPair = (p) => {
      const it = itemBag.get(p.guid);
      return { guid: p.guid, count: p.count, configId: it ? it.configId : null };
    };
    autoCook.groups = parsed.groups.map((group) => group.map(mapPair));
    autoCook.ingredients = autoCook.groups.flat();
    // Keep every recipe we know, so auto cook can switch dishes by stock
    // instead of being stuck on whichever one was learned last.
    {
      const prevRec = autoCook.recipes.get(parsed.recipeId);
      autoCook.recipes.set(parsed.recipeId, {
        recipeId: parsed.recipeId,
        cmd: cmdId,
        mode: parsed.mode,
        wireStyle: parsed.wireStyle,
        stoveGuid: parsed.stoveGuid,
        sceneId: autoCook.sceneId,
        stovePos: autoCook.stovePos,
        isFreeMode: parsed.isFreeMode,
        hadFreeModeField: parsed.hadFreeModeField,
        groups: autoCook.groups.map((g) => g.map((ing) => ({ ...ing }))),
        ingredients: autoCook.ingredients.map((ing) => ({ ...ing })),
        templateHex: autoCook.templateHex,
        outputConfigId: prevRec ? prevRec.outputConfigId : null,
        outputCount: prevRec ? prevRec.outputCount : 0,
        learnedAt: now,
        lastAt: prevRec ? prevRec.lastAt : 0,
      });
    }
    autoCook.lastError = null;
    stateDirty = true;
    if (autoCook.enabled) autoCook.nextAt = now + Math.max(1500, autoCook.intervalMs);
    if (!prev) {
      dlog('cook', `learned cook request cmd=${cmdId} recipe=${parsed.recipeId} stove=${parsed.stoveGuid} groups=${autoCook.groups.length} pairs=${parsed.pairs.map((p) => p.guid + 'x' + p.count).join(',')}`, {
        cmdId, recipeId: parsed.recipeId, stoveGuid: parsed.stoveGuid,
        groups: autoCook.groups.length, pairs: parsed.pairs, mode: parsed.mode, wireStyle: parsed.wireStyle, source,
      });
      pushEvent('cook', `learned recipe ${parsed.recipeId} (cmd ${cmdId}, ${autoCook.groups.length} portions) from ${source}`);
    }
  }

  function learnCookResponseFrame(cmdId, body, parsed) {
    const now = Date.now();
    const firstResponse = autoCook.responseCmd !== cmdId;
    autoCook.responseCmd = cmdId;
    autoCook.lastResponseAt = now;
    autoCook.lastRetcode = parsed.retcode;
    if (firstResponse) stateDirty = true;
    if (firstResponse) dlog('cook', `learned cook response cmd=${cmdId} retcode=${parsed.retcode}`, { cmdId, retcode: parsed.retcode });
    if (parsed.food && Number.isInteger(parsed.food.configId) && parsed.food.configId > 0
        && parsed.retcode === 0) {
      const changed = autoCook.outputConfigId !== parsed.food.configId;
      const learnedCfg = parsed.food.configId;
      autoCook.outputConfigId = learnedCfg;
      autoCook.outputCount = Array.isArray(parsed.results) && parsed.results.length
        ? parsed.results.reduce((sum, r) => sum + ((r.food && r.food.count) || 0), 0)
        : (parsed.food.count || 0);
      // Tag the recipe that produced this meal so multi-dish auto cook can tell
      // which dish is stocked, and identify Catch of the Day.
      {
        const rec = parsed.req ? autoCook.recipes.get(parsed.req.recipeId) : null;
        if (rec) {
          rec.outputConfigId = learnedCfg;
          rec.outputCount = autoCook.outputCount;
          rec.lastAt = now;
        }
      }
      if (changed) {
        stateDirty = true;
        dlog('cook', `learned cooked food item config=${autoCook.outputConfigId} count=${autoCook.outputCount}`, { outputConfigId: autoCook.outputConfigId, outputCount: autoCook.outputCount });
        pushEvent('cook', `learned cooked meal ${learnedCfg} (${autoCook.outputCount} portion${autoCook.outputCount === 1 ? '' : 's'})`);
      }
      // The 3936 result carries each produced item's real GUID in
      // CookExtraInfo.itemGuid (field 11). Learn it directly so auto-eat does
      // not depend on seeing the matching incremental 1631 bag update (which
      // is easily missed when the relay attaches mid-session).
      const produced = [];
      if (Array.isArray(parsed.results)) {
        for (const r of parsed.results) {
          if (!r || !r.food) continue;
          const gb = r.extra ? varintBigOf(pfield(r.extra, 11)) : null;
          if (gb !== null && gb > 0n) produced.push({ guid: gb.toString(), configId: r.food.configId, count: r.food.count });
        }
      }
      if (!produced.length && parsed.extra) {
        const gb = varintBigOf(pfield(parsed.extra, 11));
        if (gb !== null && gb > 0n) produced.push({ guid: gb.toString(), configId: parsed.food.configId, count: parsed.food.count });
      }
      for (const it of produced) {
        const existing = itemBag.get(it.guid);
        const count = existing ? Math.max(existing.count || 0, it.count) : it.count;
        // Cook output goes to the normal food bag (bag 14 / manager 1).
        itemBag.set(it.guid, { ...it, count, at: now, bagType: 14, managerType: 1 });
        badFoodUntil.delete(it.guid);
        removedBagGuids.delete(it.guid);
        stateDirty = true;
      }
      if (produced.length) {
        syncCookIngredientConfigs();
        dlog('cook', `learned ${produced.length} cooked food stack(s) from cook result`, {
          configId: learnedCfg, guids: produced.map((it) => it.guid),
        });
      }
      // Both auto-cook and auto-eat follow the food that the cook actually made,
      // whether this was a manual cook or an auto-cook batch.
      if (!autoEat.food || Number(autoEat.food.configId) !== Number(learnedCfg)) {
        autoEat.food = { ...(autoEat.food || {}), guid: null, configId: learnedCfg };
        stateDirty = true;
        dlog('cook', `auto eat food config -> ${learnedCfg} (learned from cook result)`);
        pushEvent('eat', `food target learned from cook: config ${learnedCfg}`);
      }
    }
    const pend = autoCook.pending;
    if (pend && parsed.req.recipeId === pend.recipeId && parsed.req.stoveGuid === pend.stoveGuid) {
      if (parsed.retcode !== 0) {
        finishAutoCookAttempt(now, false, `cook rejected retcode ${parsed.retcode}`);
      } else {
        finishAutoCookAttempt(now, true, 'server response', true);
      }
      return;
    }
    // Manual cook response while auto cook is enabled: hold off until the
    // bag update adds the cooked food; autoCookTick waits for it to run out.
    if (!pend && autoCook.enabled && autoCook.cmd !== null
        && parsed.req.recipeId === autoCook.recipeId && parsed.req.stoveGuid === autoCook.stoveGuid) {
      autoCook.nextAt = now + Math.max(1500, autoCook.intervalMs);
      dlog('cook', 'manual cook finished; waiting for cooked food to appear/run out', { at: autoCook.nextAt, outputConfigId: autoCook.outputConfigId });
    }
  }

  function observeCookPacket(direction, frame) {
    const body = frame.body;
    if (!body || body.length < 4 || body.length > 4096) return;
    if (direction === 'c2s') {
      const parsed = parseCookFinishBatchReqBody(body) || parseCookFinishReqBody(body);
      if (parsed) learnCookRequestFrame(frame.cmdId, body, parsed, 'manual cook request');
    } else {
      const parsed = parseCookFinishRspBody(body);
      if (parsed) learnCookResponseFrame(frame.cmdId, body, parsed);
    }
  }

  // FoodQuickBarNotify (s2c cmd 3931): repeated f1 { f1: slotIndex, f2: itemGUID }.
  // The data list is the current quickbar snapshot, so replace the old slots:
  // removed slots may be omitted or sent with guid 0, and keeping stale GUIDs
  // makes auto-eat try food that is no longer equipped.
  const trackFoodQuickBar = (body) => {
    const root = parseDeep(body);
    const now = Date.now();
    const next = new Map();
    for (const e of pfields(root, 1)) {
      if (!e.m) continue;
      const idx = numOf(pfield(e.m, 1), 0);
      const gb = varintBigOf(pfield(e.m, 2));
      if (gb === null) continue;
      const guid = gb.toString();
      if (!guid || guid === '0') continue;
      next.set(idx, { guid, at: now });
    }
    quickFoodSlots.clear();
    for (const [idx, slot] of next) quickFoodSlots.set(idx, slot);
    stateDirty = true;
  };

  const buildEatBodyForGuid = (guid) => {
    const fields = rawFields(eatTemplate || Buffer.alloc(0));
    const parts = [];
    let wroteGuid = false;
    for (const f of fields) {
      if (f.f === 1) {
        if (!wroteGuid) { parts.push(pbVarint(1, BigInt(guid))); wroteGuid = true; }
      } else if (f.f < 100) {
        // UseItemReq's food detail (field 100+) is optional and can contain
        // item/position-specific data captured from the last manual eat.
        // Replaying it for a different stack makes the server reject an
        // otherwise valid food GUID. The reference/manual-cook bootstrap
        // template is just itemGuid + count + type.
        parts.push(f.raw);
      }
    }
    if (!wroteGuid) parts.unshift(pbVarint(1, BigInt(guid)));
    return Buffer.concat(parts);
  };

  // FoodQuickBarSetReq (c2s cmd 3932): set slot 0 to the food we are about to eat.
  // The server rejects PlayEateReq with retcode 601 unless the item is the active
  // (slot 0) quickbar food, even when it is in the bag.
  const buildQuickBarSetBody = (guid) => pbMessage(1, [pbVarint(2, BigInt(guid))]);

  // Cooked meals use entity type 204 in entity-cfg.json. Detecting food by type
  // means auto eat still works when the learned meal is not the one we hold
  // (the old code only counted the single learned config, so knownFoods=0).
  const FOOD_ENTITY_TYPE = 204;
  const isFoodConfig = (configId) => {
    const rows = ENTITY_CFG[String(configId)];
    if (!rows || !rows.length) return false;
    for (const r of rows) if (r && Number(r[1]) === FOOD_ENTITY_TYPE) return true;
    return false;
  };
  const foodNameOf = (configId) => {
    const rows = ENTITY_CFG[String(configId)];
    return (rows && rows[0] && rows[0][0]) || ('#' + configId);
  };
  const foodsInBag = () => {
    const out = [];
    for (const it of itemBag.values()) {
      if (!it || it.count <= 0) continue;
      if (!isFoodConfig(it.configId)) continue;
      out.push(it);
    }
    out.sort((a, b) => (b.at || 0) - (a.at || 0));
    return out;
  };

  const pickFoodCandidate = (now) => {
    const cfg = autoEat.food && autoEat.food.configId !== undefined && autoEat.food.configId !== null
      ? Number(autoEat.food.configId) : null;
    const isBad = (g) => (badFoodUntil.get(String(g)) || 0) > now;
    // Any real food in the bag is fair game; prefer the learned/config'd meal.
    const foods = foodsInBag().filter((it) => !isBad(it.guid));
    if (foods.length) {
      if (cfg !== null) {
        const match = foods.find((it) => Number(it.configId) === cfg);
        if (match) return { guid: match.guid, configId: match.configId, at: match.at || 0, source: 'bag-preferred' };
      }
      const best = foods[0];
      return { guid: best.guid, configId: best.configId, at: best.at || 0, source: 'bag-any' };
    }
    if (cfg !== null) {
      // Strict target: only eat the configured meal (learned from the cook
      // result). Never silently fall back to a random quickbar/old food.
      let bestBag = null;
      for (const it of itemBag.values()) {
        if (it.configId !== cfg || it.count <= 0) continue;
        if (isBad(it.guid)) continue;
        if (!bestBag || (it.at || 0) > bestBag.at) {
          bestBag = { guid: it.guid, at: it.at || 0, source: 'bag' };
        }
      }
      if (bestBag) return bestBag;
      let bestQuick = null;
      let activeUnknown = null;
      for (const [idx, slot] of quickFoodSlots) {
        if (!slot || !slot.guid) continue;
        const g = slot.guid;
        const it = itemBag.get(g);
        if (isBad(g)) continue;
        if (it) {
          if (it.configId !== cfg || it.count <= 0) continue;
          if (!bestQuick || (slot.at || 0) > bestQuick.at) {
            bestQuick = { guid: g, at: slot.at || 0, source: 'quick' };
          }
        } else if (!activeUnknown || idx < activeUnknown.idx) {
          // Mid-session attach often misses the food stack's 1631 snapshot.
          // Any food quickbar slot is worth trying: the server validates the
          // GUID and a 1620/601 rejection blacklists it. Prefer slot 0.
          activeUnknown = { guid: g, at: slot.at || 0, source: 'quick-active-' + idx, idx };
        }
      }
      if (bestQuick) return bestQuick;
      if (activeUnknown) return { guid: activeUnknown.guid, at: activeUnknown.at, source: activeUnknown.source };
      return null;
    }
    let bestQuick = null;
    for (const [idx, slot] of quickFoodSlots.entries()) {
      if (!slot || !slot.guid) continue;
      const g = slot.guid;
      const it = itemBag.get(g);
      if (!it || it.count <= 0) continue;
      if (cfg !== null && Number(it.configId) !== cfg) continue;
      if (isBad(g)) continue;
      if (!bestQuick || (slot.at || 0) > bestQuick.at) {
        bestQuick = { guid: g, configId: it.configId, at: slot.at || 0, source: 'quick-' + idx };
      }
    }
    if (bestQuick) return bestQuick;
    const lastGuid = autoEat.food && autoEat.food.guid ? String(autoEat.food.guid) : null;
    if (lastGuid && !isBad(lastGuid)) {
      const it = itemBag.get(lastGuid);
      if (!it || it.count > 0) return { guid: lastGuid, at: 0, source: 'last' };
    }
    return null;
  };

  const applySemantic = (direction, frame) => {
    const cmd = frame.cmdId;
    if (direction === 's2c') {
      const now = Date.now();
      if (stealthHide && now - stealthHideAt > 6000) stealthHide = false;
      if (stealthHide) {
        if (cmd === 5015) {
          // Server accepted the synthetic handshake: keep this ack away from
          // the client too, then resume normal forwarding (5017/5018 etc).
          suppressServerPacket = true;
          stealthHide = false;
        } else if (cmd === 5017 || cmd === 5018) {
          // live entity spawn/despawn updates are forwarded to the client
        } else if ((cmd >= 5000 && cmd < 5100) || cmd === 903) {
          suppressServerPacket = true;
        }
      }
    }
    if (cmd === 5001) {
      if (direction === 's2c') applySceneData(frame.body);
      return;
    }
    if (cmd === 5015 && direction === 's2c') {
      // Scene loading done ack: the client finished the 5001 handshake.
      const wasSeq = sceneLoadSeq;
      sceneLoading = false;
      sceneReadyAt = Date.now();
      dlog('scene', `5015 loading done seq=${wasSeq} phase=${autoRefresh.phase} rapidWait=${!!rapidSync.waitingAt} creatures=${creatures.size}`);
      // Fire immediately instead of waiting for the periodic tick.
      try { autoCaptureTick(); } catch (error) { autoCapture.lastError = error.message; }
      try { autoEatTick(); } catch (error) { autoEat.lastError = error.message; }
      try { autoCookTick(); } catch (error) { autoCook.lastError = error.message; }
      try { rapidSyncTick(); } catch (error) { rapidSync.lastError = error.message; }
      return;
    }
    if (cmd === 5017 && direction === 's2c') {
      const removed = applyEntityRemoveNotify(frame.body);
      if (removed) dlog('capture', `5017 removed ${removed} creature(s)`, { removed, left: creatures.size });
      return;
    }
    if ((cmd === 5018 || cmd === 5012) && direction === 's2c') {
      const { added, touched } = applyEntityCreateNotify(frame.body, cmd === 5012);
      if (touched > 0) {
        if (added > 0) dlog('capture', `${cmd} added ${added} creature(s)`, { added, total: creatures.size });
        // Capture spawned creatures immediately, in the same packet tick.
        // Position/config updates also wake the loop: a spawn can arrive
        // before its location, and the next 5018 may be the first tick where
        // the creature is actually attackable.
        try { autoCaptureTick(); } catch (error) { autoCapture.lastError = error.message; }
        try { rapidSyncTick(); } catch (error) { rapidSync.lastError = error.message; }
      }
      return;
    }
    if (cmd === 10327 || cmd === 10328) {
      const root = parseDeep(frame.body);
      if (!root.length) return;
      if (cmd === 10328) { const w = pfield(root, 2); if (w && w.m) applyEntitySync(w.m); }
      else applyEntitySync(root);
      return;
    }
    if (cmd === 920) {
      const root = parseDeep(frame.body);
      for (const batch of pfields(root, 1)) {
        if (!batch.m) continue;
        for (const rec of batch.m) if (rec.m) readEntityRecord(rec.m);
      }
      return;
    }
    if (cmd === 150) { // item/tool world position (c2s)
      const root = parseDeep(frame.body);
      const f6 = pfield(root, 6);
      if (f6 && f6.m) {
        const x = numOf(pfield(f6.m, 1));
        const y = numOf(pfield(f6.m, 2));
        const z = numOf(pfield(f6.m, 3));
        if (typeof x === 'number' && typeof z === 'number') counters.lastToolPos = { x, y, z };
      }
      return;
    }
    if (cmd === 8967) { // player entity binding: f2 { f1: entityId, f2: uid }
      const root = parseDeep(frame.body);
      const f2 = pfield(root, 2);
      if (f2 && f2.m) {
        const id = numOf(pfield(f2.m, 1));
        const uid = numOf(pfield(f2.m, 2));
        if (uid !== null) setPlayerUid(uid);
        if (id !== null && uid !== null) upsertEntity(id, { uid });
      }
      return;
    }
    if (cmd === 10337) { // input/action: carries the player uid in f2.f3
      const root = parseDeep(frame.body);
      const f2 = pfield(root, 2);
      if (f2 && f2.m) setPlayerUid(numOf(pfield(f2.m, 3)));
      return;
    }
    if (cmd === 108) { // own player info (s2c)
      const root = parseDeep(frame.body);
      const uid = numOf(pfield(root, 1));
      if (uid !== null) setPlayerUid(uid);
      const nm = pfield(root, 4);
      if (nm && nm.txt) { playerName = nm.txt; counters.playerName = nm.txt; }
      const p22 = pfield(root, 22);
      if (p22 && p22.raw) {
        const pf = parseDeep(p22.raw);
        const x = numOf(pfield(pf, 1));
        const y = numOf(pfield(pf, 2));
        const z = numOf(pfield(pf, 3));
        if (typeof x === 'number' && typeof z === 'number') counters.lastToolPos = { x, y, z };
      }
      return;
    }
    if (cmd === 4329) { // interaction/target position (c2s)
      const root = parseDeep(frame.body);
      const f3 = pfield(root, 3);
      if (f3 && f3.m) {
        const tr = readTransform([{ f: 100, w: 2, m: f3.m }]);
        if (tr) counters.lastActionPos = tr.pos;
      }
      return;
    }
    if (cmd === 4314 || cmd === 4318) {
      registerNames(parseDeep(frame.body));
      return;
    }
    if (cmd === 4589 || cmd === 4590) {
      registerNames(parseDeep(frame.body));
      return;
    }
    if (cmd === 1631 && direction === 's2c') {
      trackBagItems(frame.body);
      return;
    }
    if ((cmd === 1630 || cmd === 1634) && direction === 's2c') {
      trackBagSnapshot(frame.body, cmd);
      return;
    }
    if (cmd === 3931 && direction === 's2c') {
      trackFoodQuickBar(frame.body);
      return;
    }
    if (cmd === 1620 && direction === 's2c') {
      // UseItemRsp: 1 retcode (0 omitted) 2 echo of request. A watering-can
      // request is identified by detail field 101 inside the echoed request.
      const root = parseDeep(frame.body);
      const retRaw = numOf(pfield(root, 1));
      const ret = (retRaw === null || retRaw === undefined) ? 0 : retRaw;
      const reqE = pfield(root, 2);
      const looksLikeWater = reqE && reqE.m && pfield(reqE.m, 101);
      if (looksLikeWater || (autoWater.pending && (!reqE || !reqE.m))) {
        const pw = autoWater.pending;
        if (pw) {
          if (ret === 0) {
            const nowW = Date.now();
            autoWater.watered += pw.guids.length;
            for (const g of pw.guids) {
              const n = gatherNodes.get(g);
              if (n) n.flower = { ...(n.flower || {}), watered: true };
              autoWater.wateredGuids.set(g, nowW);
            }
            autoWater.pending = null;
            autoWater.lastError = null;
            autoWater.nextAt = Date.now() + autoWater.intervalMs;
            stateDirty = true;
            dlog('water', `watered ${pw.guids.length} flower(s) (rpc ${pw.rpcId})`, { guids: pw.guids, rpcId: pw.rpcId });
            pushGatherLog({ ok: true, status: 'watered', name: `${pw.guids.length} flower(s)`, guid: '', detail: `watering accepted (rpc ${pw.rpcId})` });
          } else {
            autoWater.failed += 1;
            autoWater.pending = null;
            autoWater.nextAt = Date.now() + Math.max(600, autoWater.intervalMs * 2);
            autoWater.lastError = `watering rejected (retcode ${ret})`;
            pushGatherLog({ ok: false, status: 'water-failed', name: `${pw.guids.length} flower(s)`, guid: '', detail: autoWater.lastError });
          }
        }
        return;
      }
      // Eat response: 1 retcode (0 omitted) 2 echo of request
      if (ret !== 0) {
        const badGuid = autoEat.pendingGuid || (autoEat.food && autoEat.food.guid ? String(autoEat.food.guid) : null);
        if (ret === 601) {
          // 601 = the food is not the active slot-0 item yet. The item is fine;
          // just re-set the quickbar and try again instead of blacklisting it.
          autoEat.eatRetries = (autoEat.eatRetries || 0) + 1;
          autoEat.lastError = 'eat rejected (601): re-setting the food slot';
          autoEat.pendingUntil = 0;
          autoEat.pendingGuid = null;
          if (badGuid && autoEat.eatRetries < 4) {
            autoEat.preparedGuid = badGuid;
            autoEat.preparedAt = 0;
            autoEat.quickbarAckAt = 0;
            autoEat.quickbarRetries = 0;
            injectCommand(3932, buildQuickBarSetBody(badGuid));
            autoEat.preparedAt = Date.now();
            autoEat.nextAt = Date.now() + 500;
          } else {
            autoEat.preparedGuid = null;
            autoEat.eatRetries = 0;
            autoEat.nextAt = Date.now() + 2000;
          }
          pushEvent('eat', `eat retcode 601 -> re-setting slot 0 (attempt ${autoEat.eatRetries})`);
          return;
        }
        if (badGuid) {
          // Do NOT delete the item locally: the server still owns it, and a
          // wrong delete makes the food vanish from the tracker for good.
          badFoodUntil.set(String(badGuid), Date.now() + 60000);
        }
        autoEat.lastError = 'eat retcode ' + ret;
        autoEat.pendingUntil = 0;
        autoEat.pendingGuid = null;
        autoEat.preparedGuid = null;
        autoEat.nextAt = Date.now() + 400;
        pushEvent('eat', 'eat rejected retcode ' + ret + (badGuid ? ` (guid ${badGuid})` : ''));
      } else {
        autoEat.eatRetries = 0;
      }
      return;
    }
    if (cmd === 3933 && direction === 's2c') {
      // FoodQuickBarSetRsp: f1 retcode (0 omitted), f2 echoed FoodQuickBarSetReq.
      try {
        const root = parseDeep(frame.body);
        const retRaw = numOf(pfield(root, 1));
        const ret = (retRaw === null || retRaw === undefined) ? 0 : retRaw;
        if (ret === 0) {
          autoEat.quickbarAckAt = Date.now();
          autoEat.quickbarRetries = 0;
          dlog('eat', 'quickbar slot 0 confirmed by server');
        } else {
          // Slot set refused: do not fire an eat that is certain to be rejected.
          autoEat.quickbarAckAt = 0;
          autoEat.preparedGuid = null;
          autoEat.lastError = `quickbar set rejected retcode ${ret}`;
          autoEat.nextAt = Date.now() + 1200;
          pushEvent('eat', autoEat.lastError);
        }
        stateDirty = true;
      } catch { /* malformed 3933 */ }
      return;
    }
    if (cmd === 3403 && direction === 's2c') {
      // StaminaChangeNotify: 1 changeValue(int32) 2 newValue 3 playerUid 4 limit 5 foodItemId 6 reason
      // proto3 omits zero fields, so a missing newValue means stamina = 0.
      const root = parseDeep(frame.body);
      const newVal = numOf(pfield(root, 2), 0);
      const limit = numOf(pfield(root, 4));
      const food = numOf(pfield(root, 5));
      const reason = numOf(pfield(root, 6));
      const changeBig = varintBigOf(pfield(root, 1));
      const change = changeBig === null ? null : Number(BigInt.asIntN(32, changeBig));
      if (newVal !== null) { semantic.staminaPoints = newVal; semantic.staminaSource = 'packet'; }
      if (limit !== null) semantic.staminaLimit = limit;
      if (newVal !== null && newVal > 0 && autoEat.pendingUntil && Date.now() <= autoEat.pendingUntil) {
        autoEat.fed += 1;
        const used = autoEat.pendingGuid ? String(autoEat.pendingGuid) : null;
        if (used) {
          const it = itemBag.get(used);
          if (it) {
            it.count = Math.max(0, (it.count || 1) - 1);
            if (it.count <= 0) itemBag.delete(used);
          }
        }
        autoEat.pendingUntil = 0;
        autoEat.pendingGuid = null;
        autoEat.preparedGuid = null;
        autoEat.lastSentAt = 0;
        pushEvent('eat', `stamina restored to ${newVal}/${limit ?? semantic.staminaLimit ?? '?'}`);
      }
      if (food) {
        // The stamina packet only says what was just eaten; if a cook result
        // already taught the meal config, keep that as the single source of
        // truth so a stale/other food can never override the cooked meal.
        if (autoCook.outputConfigId !== null && autoCook.outputConfigId !== undefined) {
          if (!autoEat.food || Number(autoEat.food.configId) !== Number(autoCook.outputConfigId)) {
            autoEat.food = { ...(autoEat.food || {}), guid: null, configId: Number(autoCook.outputConfigId) };
            stateDirty = true;
          }
        } else {
          autoEat.food = { ...(autoEat.food || {}), configId: food };
        }
      }
      return;
    }
    if (direction === 'c2s' && cmd === 1619) {
      // UseItemReq. A watering-can splash carries detail field 101
      // (UseItemWateringCanParam with targetGuidList); otherwise it is the
      // food/eat request auto-eat learns.
      const t = parseDeep(frame.body);
      if (pfield(t, 101)) { learnWaterTemplate(frame.body); return; }
      // Eat request (CsPacketModuleUtil.EatFood -> server): 1 itemGUID 2 count 3 type
      eatCmd = 1619;
      eatTemplate = frame.body;
      const guildVal = numOf(pfield(t, 1));
      if (guildVal !== null && eatTemplate) {
        autoEat.food = { ...(autoEat.food || {}), guid: String(guildVal) };
      }
      return;
    }
    if (cmd === 902 && direction === 'c2s') {
      // Scene enter / refresh request (enter home/visit scene or return).
      lastObserved902 = { body: Buffer.from(frame.body), at: Date.now() };
      dlog('refresh', `observed c2s 902 body=${frame.body.toString('hex')}`, { at: lastObserved902.at });
      // Fast-travel bookkeeping: remember the point so it can be replayed.
      try {
        const root902 = parseDeep(frame.body);
        const pid = numOf(pfield(root902, 1));
        if (pid !== null && pid !== undefined && Number.isFinite(Number(pid))) {
          const pguid = varintBigOf(pfield(root902, 2));
          const key = Number(pid);
          const rec = fastTravel.points.get(key) || {
            pointId: key, pointGuid: null, label: '', sceneId: null, count: 0, lastAt: 0,
            bodyHex: frame.body.toString('hex'),
          };
          if (pguid !== null) rec.pointGuid = pguid.toString();
          rec.count += 1;
          rec.lastAt = Date.now();
          rec.bodyHex = frame.body.toString('hex');
          fastTravel.points.set(key, rec);
          fastTravel.lastPointId = key;
          fastTravel.lastPointAt = Date.now();
          stateDirty = true;
          dlog('travel', `learned fast-travel point ${key}${rec.label ? ' (' + rec.label + ')' : ''}`, { pointId: key, guid: rec.pointGuid });
        }
      } catch { /* malformed 902 body: keep refresh logic, skip fast travel */ }
      return;
    }
    if (cmd === 903 && direction === 's2c') {
      const root = parseDeep(frame.body);
      const ret = numOf(pfield(root, 1));
      dlog('refresh', `s2c 903 scene enter ack retcode=${ret}`, { retcode: ret, body: frame.body.toString('hex') });
      if (ret !== null && ret !== undefined && ret !== 0
          && (autoRefresh.phase === 'waiting_enter' || autoRefresh.phase === 'waiting_return')) {
        const phase = autoRefresh.phase;
        autoRefresh.phase = 'idle';
        autoRefresh.failures += 1;
        autoRefresh.nextAt = Date.now() + 5000;
        autoRefresh.lastError = `scene refresh ${phase === 'waiting_enter' ? 'enter' : 'return'} rejected (retcode ${ret})`;
        dlog('refresh', autoRefresh.lastError, { phase, retcode: ret, target: autoRefresh.targetScene, auxSceneId });
        pushEvent('refresh', autoRefresh.lastError);
      }
      return;
    }
    if (direction === 'c2s' && GATHER_CMDS.has(cmd)) {
      // Gather commands (943 PickUpEntity, 990 BatchPickUp, 3601 HarvestPlant,
      // 992 InteractEntityStart, 348 PickTemporaryItem): learn the real
      // client's request bodies so auto gather can replay/adapt them.
      learnGatherTemplate(cmd, frame.body);
      return;
    }
    if (cmd === 125 && direction === 'c2s') {
      // MapPlayAttackReq (capture request): remember it only when it is a real
      // capture request (playGUID + objGUID + posInList), so a tool swing
      // sending cmd 125 without posInList cannot poison the template.
      const parsed = rawFields(frame.body);
      if (isValidCaptureTemplate(parsed)) {
        attackTemplate = parsed;
        attackTemplateAt = Date.now();
        attackTemplateSeeded = false;
        autoCapture.lastError = null;
        autoCapture.templateRejects = 0;
        autoCapture.templateStale = false;
        dlog('capture', `learned capture template (${parsed.length} fields)`);
      } else {
        dlog('capture', 'ignored cmd 125 template without posInList/playGUID');
      }
      return;
    }
    if (cmd === 34 && direction === 's2c') {
      // ProtoFreqLimitNotify: retcode + rejected cmdId. The attack was not
      // processed, so back off the governor and leave the target retryable.
      const root = parseDeep(frame.body);
      const ret = numOf(pfield(root, 1));
      const related = numOf(pfield(root, 2));
      const now34 = Date.now();
      if (related === 125) {
        const pend = autoCapture.pending;
        const prevLimitAt = autoCapture.lastLimitAt || 0;
        // Duplicate notifications for the same rejected burst arrive with no
        // pending request left; a real retry rejected again has pend.at newer
        // than lastLimitAt and must escalate immediately even within 1.5s.
        const newEpisode = prevLimitAt === 0 || now34 - prevLimitAt > 1500
          || !!(pend && pend.at > prevLimitAt);
        const factor = prevLimitAt > 0 ? 1.35 : 2;
        autoCapture.rateLimited += 1;
        autoCapture.successStreak = 0;
        autoCapture.cleanSinceBackoff = 0;
        if (newEpisode) {
          autoCapture.lastLimitAt = now34;
          autoCapture.capturesSinceLimit = 0;
          autoCapture.depth = Math.max(1, Math.floor(autoCapture.depth / 2));
          // Back off in proportion to the current rate, with no upper ceiling.
          // A zero gap starts the first backoff at a small 20ms probe; the
          // resulting gap becomes the learned floor until clean captures probe
          // below it again.
          autoCapture.governorMs = Math.max(20, Math.ceil(autoCapture.governorMs * factor));
          autoCapture.governorFloorMs = autoCapture.governorMs;
          autoCapture.paceMs = autoCapture.governorMs;
        }
        autoCapture.nextAt = Math.max(autoCapture.nextAt, now34 + autoCapture.governorMs);
        // Every in-flight attack belongs to the rejected burst.
        const affected = newEpisode ? [...autoCapture.pendings.values()] : (pend ? [pend] : []);
        for (const p of affected) {
          clearCapturePending(p.guid);
          autoCapture.failed += 1;
          // A rejected burst is a server-frequency event, not a bad creature:
          // let burst targets retry on the next safe tick once the backoff opens.
          // A lone rejected target still gets the normal short target cooldown.
          if (affected.length > 1) attempted.delete(String(p.guid));
          else attempted.set(String(p.guid), now34);
          pushCaptureLog({ ok: false, status: 'rejected', name: p.name || ('#' + p.guid), guid: p.guid, configId: p.configId, rpcId: p.rpcId, detail: `rate-limited retcode ${ret} (cmd ${related}); backoff ${autoCapture.governorMs}ms` });
        }
        if (affected.length || autoCapture.lastError !== `rate-limited (retcode ${ret})`) {
          autoCapture.lastError = `rate-limited (retcode ${ret}); governor now ${autoCapture.governorMs}ms, depth ${autoCapture.depth}`;
          dlog('capture', `rate-limited retcode ${ret} (cmd ${related}); governor=${autoCapture.governorMs}ms depth=${autoCapture.depth} episode=${newEpisode}`, { retcode: ret, cmdId: related, affected: affected.length, rpcId: pend && pend.rpcId });
          if (affected.length) pushEvent('capture', `rate-limited; slowing to ${autoCapture.governorMs}ms`);
        }
      } else if (autoGather.pending && Number(related) === autoGather.pending.cmd) {
        const pg = autoGather.pending;
        autoGather.paceMs = Math.min(1500, Math.max(250, Math.round((autoGather.paceMs || 0) * 2) || 250));
        autoGather.nextAt = Math.max(autoGather.nextAt, now34 + autoGather.paceMs);
        failGatherPending(`rate-limited (retcode ${ret}, cmd ${related}); pacing +${autoGather.paceMs}ms`, pg);
      } else if (autoWater.pending && Number(related) === 1619) {
        const pw = autoWater.pending;
        autoWater.failed += 1;
        autoWater.pending = null;
        autoWater.nextAt = now34 + Math.max(500, autoWater.intervalMs * 2);
        autoWater.lastError = `watering rate-limited (retcode ${ret})`;
        pushGatherLog({ ok: false, status: 'water-failed', name: `${pw.guids.length} flowers`, guid: '', detail: autoWater.lastError });
      }
      return;
    }
    if (cmd === 364 && direction === 's2c') {
      // DailyObtainItemNotify: f1 itemConfigId. Real capture rewards arrive
      // here with the captured creature's config; only this (or the matching
      // bag add in 1631) confirms a capture.
      const root = parseDeep(frame.body);
      const cfg = numOf(pfield(root, 1));
      if (cfg === null) return;
      const pend = [...autoCapture.pendings.values()].find((p) => p.configId === cfg);
      const acked = pend ? null : takeCaptureAck(cfg);
      if (pend || acked) {
        checkCaptureConfirmed(cfg, pend || acked);
        try { autoCaptureTick(); } catch (error) { autoCapture.lastError = error.message; }
        try { rapidSyncTick(); } catch (error) { rapidSync.lastError = error.message; }
      }
      return;
    }
    if (cmd === 124 && direction === 's2c') {
      // MapPlayAttackRsp: f1 retcode, f4 objGUID (the attacked creature).
      // retcode 0 = accepted. With pipelining, match the specific guid; an
      // omitted guid falls back to the oldest in-flight request.
      const root124 = parseDeep(frame.body);
      const ret124raw = numOf(pfield(root124, 1));
      const ret124 = (ret124raw === null || ret124raw === undefined) ? 0 : ret124raw;
      const objGuid124 = varintBigOf(pfield(root124, 4));
      let pend124 = null;
      if (objGuid124 !== null) pend124 = autoCapture.pendings.get(String(objGuid124)) || null;
      if (!pend124 && autoCapture.pendings.size) pend124 = autoCapture.pendings.values().next().value;
      if (pend124) {
        if (ret124 === 0) {
          if (!pend124.ackedAt) {
            pend124.ackedAt = Date.now();
            pushCaptureAck(pend124);
            clearCapturePending(pend124.guid);
            dlog('capture', `attack accepted (124 ret 0) for ${pend124.name || pend124.guid}`, { guid: pend124.guid, rpcId: pend124.rpcId, governorMs: autoCapture.governorMs, depth: autoCapture.depth });
          }
        } else {
          clearCapturePending(pend124.guid);
          autoCapture.failed += 1;
          autoCapture.successStreak = 0;
          if (ret124 === 43) {
            autoCapture.capturesSinceLimit = 0;
            autoCapture.cleanSinceBackoff = 0;
            autoCapture.successStreak = 0;
            autoCapture.governorMs = Math.max(20, Math.ceil(autoCapture.governorMs * 1.8));
            autoCapture.governorFloorMs = autoCapture.governorMs;
            autoCapture.paceMs = autoCapture.governorMs;
          } else if (ret124 === 145) {
            // 145 = stamina is 0 (verified live by yoko008/petit-pro). This is
            // NOT a template problem: remember the empty bar, pause capture
            // briefly and let auto-eat refill it.
            if (semantic.staminaPoints === null || semantic.staminaPoints > 0) {
              semantic.staminaPoints = 0;
              semantic.staminaSource = 'packet';
            }
            autoCapture.templateRejects = 0;
            autoCapture.lastError = 'stamina is 0 - waiting to eat';
            autoCapture.nextAt = Math.max(autoCapture.nextAt, Date.now() + 1000);
            try { autoEat.nextAt = 0; autoEatTick(); } catch { /* ignore */ }
            dlog('capture', `stamina is 0 (ret 145) for ${pend124.name || pend124.guid}; waiting to eat`);
            pushEvent('capture', `stamina is 0 (ret 145) - waiting for auto eat`);
          } else {
            // Non-rate-limit rejection (e.g. other refusal). Rejections are frequently
            // transient (creature already taken, brief server desync), so a
            // small number is normal: retry with backoff and only park the
            // feature after a long run of failures.
            autoCapture.templateRejects += 1;
            autoCapture.successStreak = 0;
            autoCapture.governorMs = Math.max(20, Math.ceil(autoCapture.governorMs * 1.15));
            if (autoCapture.templateRejects >= 12 && !autoCapture.templateStale) {
              autoCapture.templateStale = true;
              autoCapture.lastError = `capture rejected ${autoCapture.templateRejects}x in a row - catch one creature manually to relearn the template`;
              dlog('capture', `template marked stale after ${autoCapture.templateRejects} consecutive rejections`, { retcode: ret124 });
              pushEvent('capture', autoCapture.lastError);
              pushCaptureLog({ ok: false, status: 'notice', name: 'template', guid: '', configId: null, rpcId: null, detail: `${autoCapture.templateRejects} rejections in a row - catch one creature manually to relearn` });
            }
          }
          const rejectedAt = Date.now();
          attempted.set(String(pend124.guid), rejectedAt);
          autoCapture.nextAt = Math.max(autoCapture.nextAt, rejectedAt + autoCapture.governorMs);
          dlog('capture', `attack rejected (124 ret ${ret124}) for ${pend124.name || pend124.guid}`, { retcode: ret124, guid: pend124.guid, rpcId: pend124.rpcId });
          pushEvent('capture', `attack rejected (ret ${ret124}) for ${pend124.name || pend124.guid}`);
          pushCaptureLog({ ok: false, status: 'rejected', name: pend124.name || ('#' + pend124.guid), guid: pend124.guid, configId: pend124.configId, rpcId: pend124.rpcId, detail: `attack rejected retcode ${ret124}` });
        }
      }
      try { autoCaptureTick(); } catch (error) { autoCapture.lastError = error.message; }
      try { rapidSyncTick(); } catch (error) { rapidSync.lastError = error.message; }
      return;
    }
    if (cmd === 909 && direction === 's2c') {
      // SceneEntityDropNotify: f1 = dropSource { guid, configId, pos, rot },
      // f4 = dropEntityList (same EntityData layout as 5018: guid, type=101,
      // configId, pos). New floor drops become pickup targets; a dropSource
      // matching the pending chop target means the node broke.
      try {
        const root = parseDeep(frame.body);
        let srcGuid = null;
        const src = pfield(root, 1);
        if (src && src.m) srcGuid = varintBigOf(pfield(src.m, 1));
        let added = 0;
        for (const de of pfields(root, 4)) {
          if (!de.m) continue;
          const node = gatherNodeFromEntityData(de.m, 'drop');
          if (node) {
            node.sourceGuid = srcGuid !== null ? srcGuid.toString() : null;
            node.fromDropNotify = true;
            trackGatherNode(node);
            added += 1;
          }
        }
        if (added > 0) {
          stateDirty = true;
          dlog('gather', `${added} floor drop(s) appeared near ${srcGuid !== null ? 'entity ' + srcGuid : 'unknown source'}`);
        }
        const pg = autoGather.pending;
        if (pg && pg.cmd === 992 && srcGuid !== null && String(srcGuid) === pg.guid) {
          finishGatherPending('chopped'); // node broke and dropped its loot
        }
      } catch { /* malformed 909 */ }
      return;
    }
    if (cmd === 944 && direction === 's2c') {
      // PickUpEntityRsp: f1 retcode (0 omitted), f2 entityGuid.
      try {
        const root = parseDeep(frame.body);
        const retRaw = numOf(pfield(root, 1));
        const ret = (retRaw === null || retRaw === undefined) ? 0 : retRaw;
        const guid = varintBigOf(pfield(root, 2));
        const pg = autoGather.pending;
        if (pg && pg.cmd === 943 && (guid === null || String(guid) === pg.guid)) {
          if (ret === 0) {
            finishGatherPending('picked');
          } else {
            gatherNodes.delete(pg.guid); // unusable drop (expired / too far)
            failGatherPending(`pickup rejected (retcode ${ret})`, pg);
          }
        }
      } catch { /* malformed 944 */ }
      return;
    }
    if (cmd === 993 && direction === 's2c') {
      // InteractEntityStartRsp: f1 retcode, f2 = echoed InteractEntityStartReq.
      try {
        const root = parseDeep(frame.body);
        const ret = numOf(pfield(root, 1));
        const reqE = pfield(root, 2);
        const guid = reqE && reqE.m ? varintBigOf(pfield(reqE.m, 1)) : null;
        const pg = autoGather.pending;
        if (pg && pg.cmd === 992 && (guid === null || String(guid) === pg.guid)) {
          if (ret === null || ret === undefined || ret === 0) {
            pg.acked = true;
            if (pg.templateKey) markGatherTemplateResult(pg.templateKey, true);
            pg.nextSwingAt = Date.now() + Math.max(120, autoGather.swingMs || 350);
            dlog('gather', `swing ${pg.swings} accepted on ${pg.name || pg.guid}`);
          } else {
            // Rejected: remember this variant as bad and let the next attempt
            // try another learned signature instead of giving up entirely.
            if (pg.templateKey) markGatherTemplateResult(pg.templateKey, false);
            autoGather.verbatim.delete(pg.guid); // a rejected exact replay is no longer trustworthy
            gatherAttempted.delete(pg.guid); // retry immediately with the next variant
            failGatherPending(`interaction rejected (retcode ${ret})`, pg);
          }
        }
      } catch { /* malformed 993 */ }
      return;
    }
    if (cmd === 3602 && direction === 's2c') {
      // HarvestPlantRsp: f1 retcode, f2 = echoed HarvestPlantReq.
      try {
        const root = parseDeep(frame.body);
        const ret = numOf(pfield(root, 1));
        const reqE = pfield(root, 2);
        const guid = reqE && reqE.m ? varintBigOf(pfield(reqE.m, 1)) : null;
        const pg = autoGather.pending;
        if (pg && pg.cmd === 3601 && (guid === null || String(guid) === pg.guid)) {
          if (ret === null || ret === undefined || ret === 0) {
            markGatherTemplateResult(pg.actionKey || 'plant:3601', true);
            finishGatherPending('harvested');
          } else {
            markGatherTemplateResult(pg.actionKey || 'plant:3601', false);
            failGatherPending(`harvest rejected (retcode ${ret})`, pg);
          }
        }
      } catch { /* malformed 3602 */ }
      return;
    }
    if (cmd === 1670 && direction === 's2c') {
      applyOwnedNotify(frame.body);
      try { autoCaptureTick(); } catch (error) { autoCapture.lastError = error.message; }
      try { rapidSyncTick(); } catch (error) { rapidSync.lastError = error.message; }
      return;
    }
    if (commandSchemas.has(cmd)) {
      const schema = commandSchemas.get(cmd);
      try {
        const fieldsDeep = parseDeep(frame.body);
        schema({ frame, fields: fieldsDeep, semantic, counters, log, decoder: api });
      } catch (error) {
        counters.decodeErrors += 1;
        log(`[decoder] schema for cmd ${cmd} failed: ${error.message}`);
      }
    }
  };

  // Build a cmd 125 (MapPlayAttackReq) body for `creature`, reusing the field
  // layout of the last real request (only objGUID changes).
  // Swing origin for the current attack: the player's own position (the server
  // validates that the swing started where the player stands), falling back to
  // the target's position and finally to the template's origin.
  const attackOrigin = (creature) => {
    const tplPos = (() => {
      for (const e of attackTemplate || []) {
        if (!e || e.f !== 14) continue;
        const raw = Buffer.isBuffer(e.raw) ? e.raw : Buffer.from(String(e.raw || ''), 'hex');
        if (raw.length < 4) continue;
        const m = parseDeep(raw);
        const x = numOf(pfield(m, 1));
        const y = numOf(pfield(m, 2));
        const d = numOf(pfield(m, 3));
        if (x !== null && y !== null) return { x, y, dir: d || 1 };
      }
      return null;
    })();
    const fromPlayer = playerPos && typeof playerPos.x === 'number' && typeof playerPos.z === 'number'
      ? { x: Math.round(playerPos.x), y: Math.round(playerPos.z), dir: 1 }
      : null;
    const fromCreature = creature && creature.plane
      ? { x: creature.plane.x, y: creature.plane.y, dir: creature.plane.dir || 1 }
      : null;
    // The server validates that posInList is where the target stands, so the
    // creature's own plane wins whenever it is known.
    return fromCreature || fromPlayer || tplPos || { x: 855, y: 416, dir: 1 };
  };

  const buildAttackBody = (creature) => {
    const tpl = attackTemplate;
    const parts = [];
    const tool = CATCH_TOOL_BY_KIND[creature.kind] || null;
    const aux = CATCH_AUX_DEFAULT;
    const have = new Set();
    if (tpl) {
      for (const e of tpl) {
        if (e.f === 3) { parts.push(pbVarint(3, creature.guid)); have.add(3); }
        else if (e.f === 1) {
          parts.push(playerGuid !== null ? pbVarint(1, playerGuid) : e.raw);
          have.add(1);
        }
        else if (e.f === 2) { /* rebuilt below with the tool config for this creature kind */ }
        else if (e.f === 14) { /* rebuilt below with the fixed posInList aux the server accepts */ }
        else if (e.f === 15) { /* AoE extra, not part of a capture */ }
        else { parts.push(e.raw); have.add(e.f); }
      }
    }
    if (!have.has(1) && playerGuid !== null) parts.push(pbVarint(1, playerGuid));
    // 0x007d f2 selects the tool server-side: fish=160, insect=236, shore=520.
    // Verified live by yoko008/petit-pro; no 0x007a equip packet is needed.
    parts.push(pbVarint(2, tool !== null ? tool : 136));
    if (!have.has(3)) parts.push(pbVarint(3, creature.guid));
    if (!have.has(11)) parts.push(pbVarint(11, 1));
    // f14 posInList aux: client values vary per target but the server accepts (889,441,1) for all kinds.
    parts.push(pbMessage(14, [pbVarint(1, aux.x), pbVarint(2, aux.y), pbVarint(3, aux.dir)]));
    return Buffer.concat(parts);
  };

  const captureBlockReason = (creature) => {
    if (autoCapture.skipPrismatic !== false && creature.prismatic === true) return 'prismatic';
    if (autoCapture.unknownPrismaticPolicy === 'skip' && creature.prismatic === null) return 'prismatic-unknown';
    if (autoCapture.skipSpecialShadow === true && creature.kind === 'specialshadow') return 'special-shadow';
    return null;
  };

  const sendCaptureRequest = (creature) => {
    if (!isValidCaptureTemplate(attackTemplate)) {
      const msg = 'no valid capture template (catch one creature manually)';
      if (autoCapture.lastError !== msg) {
        autoCapture.lastError = msg;
        dlog('capture', msg);
        pushEvent('capture', msg);
      }
      return false;
    }
    if (typeof onInject !== 'function') {
      autoCapture.lastError = 'no injector';
      return false;
    }
    headState.rpcId += 1;
    headState.clientSequenceId += 1;
    const rpcId = headState.rpcId;
    const head = buildHead({ rpcId, clientSequenceId: headState.clientSequenceId, sentMs: Date.now() });
    const body = buildAttackBody(creature);
    const frame = buildFrame(125, head, body);
    onInject(frame);
    autoCapture.attempts += 1;
    const pend = {
      guid: creature.guid, configId: creature.configId, name: creature.name,
      rpcId, at: Date.now(), ackedAt: 0,
    };
    autoCapture.pendings.set(String(creature.guid), pend);
    autoCapture.pending = pend;
    autoCapture.currentTarget = { guid: creature.guid, name: creature.name, configId: creature.configId };
    attempted.set(String(creature.guid), Date.now());
    dlog('inject', `capture 125 rpc=${rpcId} guid=${creature.guid} cfg=${creature.configId} name=${creature.name || '?'}`, {
      rpcId, guid: creature.guid, configId: creature.configId, dist: distanceToCreature(creature),
    });
    pushEvent('attack', `sent capture request for ${creature.name || creature.guid} (rpc ${rpcId})`);
    return true;
  };

  let lastManualCaptureAt = 0;
  const captureOnce = (guid, opts = {}) => {
    const key = String(guid);
    const creature = creatures.get(key);
    if (!creature) return { ok: false, error: 'unknown creature guid ' + key };
    const now = Date.now();
    if (sceneLoadBusy(now)) return { ok: false, error: 'scene is loading, try again in a moment' };
    const blocked = captureBlockReason(creature);
    if (blocked) return { ok: false, error: 'capture skipped by policy: ' + blocked };
    if (!opts.force && now - lastManualCaptureAt < CAPTURE_MIN_GAP_MS) {
      return { ok: false, error: 'capture cooldown (' + CAPTURE_MIN_GAP_MS + 'ms)', retryInMs: CAPTURE_MIN_GAP_MS - (now - lastManualCaptureAt) };
    }
    if (autoCapture.pendings.has(key)) return { ok: false, error: 'capture already in flight for this creature' };
    if (!isValidCaptureTemplate(attackTemplate)) return { ok: false, error: 'no valid capture template (catch one creature manually first)' };
    const sent = sendCaptureRequest(creature);
    if (!sent) return { ok: false, error: autoCapture.lastError || 'could not send capture request' };
    lastManualCaptureAt = now;
    const pend = autoCapture.pending;
    return { ok: true, guid: creature.guid, name: creature.name, configId: creature.configId, rpcId: pend ? pend.rpcId : null };
  };
  const distanceToCreature = (c) => {
    if (c.x === null || c.z === null) return Infinity;
    if (!playerPos || typeof playerPos.x !== 'number') return 0;
    const dx = c.x - playerPos.x;
    const dz = c.z - playerPos.z;
    return Math.hypot(dx, dz);
  };

  let autoCaptureWakeTimer = null;
  let autoCaptureWakeAt = 0;
  const scheduleAutoCaptureTick = (delayMs) => {
    const delay = Math.max(0, Math.min(2147483647, Math.round(Number(delayMs) || 0)));
    const dueAt = Date.now() + delay;
    if (autoCaptureWakeTimer && dueAt >= autoCaptureWakeAt) return;
    if (autoCaptureWakeTimer) clearTimeout(autoCaptureWakeTimer);
    autoCaptureWakeAt = dueAt;
    autoCaptureWakeTimer = setTimeout(() => {
      autoCaptureWakeTimer = null;
      autoCaptureWakeAt = 0;
      try { autoCaptureTick(); } catch (error) { autoCapture.lastError = error.message; }
    }, delay);
    autoCaptureWakeTimer.unref?.();
  };

  const autoCaptureTick = () => {
    if (!autoCapture.enabled) { ddecision('autoCapture', 'disabled'); return; }
    const now = Date.now();
    if (autoRefresh.phase !== 'idle') { ddecision('autoCapture', 'blocked by refresh phase', autoRefresh.phase); return; }
    if (sceneLoadBusy(now)) { ddecision('autoCapture', 'scene loading'); return; }

    // Expire each in-flight attack independently.
    for (const pend of [...autoCapture.pendings.values()]) {
      const waitMs = pend.ackedAt ? 80 : 1200;
      if (now - (pend.ackedAt || pend.at) < waitMs) continue;
      clearCapturePending(pend.guid);
      autoCapture.failed += 1;
      const wasAcked = !!pend.ackedAt;
      let strikes = ghostStrikes.get(String(pend.guid)) || 0;
      if (!wasAcked) {
        strikes += 1;
        ghostStrikes.set(String(pend.guid), strikes);
        // An unanswered pipelined attack usually means the server processes
        // one attack at a time for this command: shrink the pipeline quickly.
        if (autoCapture.depth > 1) autoCapture.depth = Math.max(1, Math.floor(autoCapture.depth / 2));
      }
      dlog('capture', `no confirmation for ${pend.name || pend.guid} after ${now - pend.at}ms${wasAcked ? ' (attack was accepted)' : ''} (rpc ${pend.rpcId})`, { guid: pend.guid, rpcId: pend.rpcId });
      pushEvent('capture', `no confirmation for ${pend.name || pend.guid}`);
      pushCaptureLog({ ok: false, status: 'timeout', name: pend.name || ('#' + pend.guid), guid: pend.guid, configId: pend.configId, rpcId: pend.rpcId, detail: `no reward packet after ${now - pend.at}ms${wasAcked ? ' (attack accepted)' : ''}` });
      if (strikes >= 2 && creatures.delete(String(pend.guid))) {
        ghostStrikes.delete(String(pend.guid));
        attempted.delete(String(pend.guid));
        dlog('capture', `evicted ghost creature ${pend.name || pend.guid} (guid ${pend.guid}) after ${strikes} unanswered attempts`, { guid: pend.guid, configId: pend.configId });
        pushEvent('capture', `removed stale creature ${pend.name || pend.guid} - server no longer has it`);
        pushCaptureLog({ ok: false, status: 'evicted', name: pend.name || ('#' + pend.guid), guid: pend.guid, configId: pend.configId, rpcId: pend.rpcId, detail: `removed after ${strikes} unanswered attempts (server no longer has this entity)` });
      }
    }

    while (true) {
      if (autoCapture.templateStale) {
        ddecision('autoCapture', 'stale template', 'catch one creature manually to relearn');
        return;
      }
      if (autoCapture.pendings.size >= Math.max(1, autoCapture.depth)) {
        ddecision('autoCapture', 'pipeline full', `${autoCapture.pendings.size}/${autoCapture.depth}`);
        return;
      }
      const loopNow = Date.now();
      // Hard spacing gate: honour the floor even if the governor or a deep
      // pipeline would otherwise let several attacks go out in one tick.
      if (autoCapture.lastSentAt && loopNow - autoCapture.lastSentAt < CAPTURE_MIN_GAP_MS) {
        const waitMs = CAPTURE_MIN_GAP_MS - (loopNow - autoCapture.lastSentAt);
        autoCapture.nextAt = Math.max(autoCapture.nextAt, loopNow + waitMs);
        scheduleAutoCaptureTick(waitMs);
        ddecision('autoCapture', 'hard 500ms spacing', `${waitMs}ms left`);
        return;
      }
      if (loopNow < autoCapture.nextAt) {
        // Wake on the exact governor-ready tick instead of waiting for the
        // periodic safety-net timer (which remains as a fallback).
        scheduleAutoCaptureTick(autoCapture.nextAt - loopNow);
        ddecision('autoCapture', 'governor cooldown', `${autoCapture.nextAt - loopNow}ms left`);
        return;
      }
      if (semantic.staminaPoints !== null && semantic.staminaPoints < 2) {
        ddecision('autoCapture', 'no stamina', `${semantic.staminaPoints}/${semantic.staminaLimit ?? '?'}`);
        autoCapture.nextAt = Math.max(autoCapture.nextAt, loopNow + 1000);
        try { autoEat.nextAt = 0; autoEatTick(); } catch { /* ignore */ }
        scheduleAutoCaptureTick(1000);
        return;
      }
      const all = [...creatures.values()];
      const eligible = all.filter((c) => c.kind !== 'shell' && c.x !== null && c.z !== null
        && !autoCapture.pendings.has(String(c.guid)));
      const candidates = eligible.filter((c) => !captureBlockReason(c));
      if (!candidates.length) {
        if (eligible.length) ddecision('autoCapture', 'all creatures filtered by prismatic policy', `eligible=${eligible.length}`);
        else ddecision('autoCapture', 'no capturable creatures', `total=${all.length}`);
        return;
      }
      candidates.sort((a, b) => distanceToCreature(a) - distanceToCreature(b));
      // Failed/acked targets wait briefly before being re-attacked, but fresh
      // creatures are never held back by another creature's retry cooldown.
      const retryMs = Math.max(2000, autoCapture.governorMs * 8);
      const pick = candidates.find((c) => loopNow - (attempted.get(String(c.guid)) || 0) >= retryMs);
      if (!pick) { ddecision('autoCapture', 'all creatures in retry cooldown', `candidates=${candidates.length} retryMs=${retryMs}`); return; }
      if (!sendCaptureRequest(pick)) return;
      autoCapture.lastSentAt = Date.now();
      autoCapture.nextAt = Date.now() + autoCapture.governorMs;
      ddecision('autoCapture', 'sent capture request', `${pick.name || pick.guid} cfg=${pick.configId} dist=${Math.round(distanceToCreature(pick))} governor=${autoCapture.governorMs} depth=${autoCapture.depth}`);
      // Never fill more pipeline slots in the same tick: that would defeat the
      // hard spacing floor. The scheduler wakes us again after the gap.
      if (autoCapture.governorMs > 0) continue;
      return;
    }
  };

  const autoEatTick = () => {
    if (!autoEat.enabled) { ddecision('autoEat', 'disabled'); return; }
    if (autoRefresh.phase !== 'idle') { ddecision('autoEat', 'blocked by refresh phase', autoRefresh.phase); return; }
    const now = Date.now();
    if (sceneLoadBusy(now)) { ddecision('autoEat', 'scene loading'); return; }
    if (semantic.staminaPoints === null) { ddecision('autoEat', 'waiting for stamina packet'); return; }
    // Adaptive threshold: eat before stamina hits 0 so play is never
    // interrupted. Default 15% of the bar, configurable via thresholdPct.
    {
      const limit = Number(semantic.staminaLimit) > 0 ? Number(semantic.staminaLimit) : 0;
      const pct = Number(autoEat.thresholdPct);
      const thresholdPct = Number.isFinite(pct) && pct > 0 ? Math.min(90, pct) : 15;
      const threshold = limit
        ? Math.max(1, Math.min(limit - 1, Math.round(limit * thresholdPct / 100)))
        : 1;
      autoEat.threshold = threshold;
      if (semantic.staminaPoints > threshold) {
        ddecision('autoEat', 'stamina ok', `${semantic.staminaPoints}/${limit || '?'} (eats at ${threshold})`);
        return;
      }
    }
    if (now < autoEat.nextAt) { ddecision('autoEat', 'cooldown', `${autoEat.nextAt - now}ms left`); return; }
    if (eatCmd === null || !eatTemplate) {
      if (autoEat.lastError !== 'no PlayEateReq seen yet (eat a food item once)') {
        autoEat.lastError = 'no PlayEateReq seen yet (eat a food item once)';
        dlog('eat', 'no eat template learned yet');
        pushEvent('eat', 'no food packet yet - eat one food item in game once');
      }
      ddecision('autoEat', 'no eat packet template');
      return;
    }
    if (typeof onInject !== 'function') { autoEat.lastError = 'no injector'; return; }
    if (autoEat.preparedGuid) {
      // Wait briefly for the 3933 quickbar-set ack, but do not wait forever.
      const waited = now - autoEat.preparedAt;
      const acked = autoEat.quickbarAckAt >= autoEat.preparedAt;
      if (!acked && waited < 600) return;
      if (!acked && autoEat.quickbarRetries < 2) {
        // Slot 0 never confirmed: set it again instead of firing a doomed eat.
        autoEat.quickbarRetries += 1;
        const guid = autoEat.preparedGuid;
        injectCommand(3932, buildQuickBarSetBody(guid));
        autoEat.preparedAt = now;
        autoEat.nextAt = now + 400;
        dlog('eat', `quickbar set not acked, retrying (${autoEat.quickbarRetries}/2) for ${guid}`);
        ddecision('autoEat', 'quickbar retry', `${autoEat.quickbarRetries}/2 guid=${guid}`);
        return;
      }
      const guid = autoEat.preparedGuid;
      const body = buildEatBodyForGuid(guid);
      autoEat.food = { ...(autoEat.food || {}), guid };
      headState.rpcId += 1;
      headState.clientSequenceId += 1;
      const head = buildHead({ rpcId: headState.rpcId, clientSequenceId: headState.clientSequenceId, sentMs: now });
      const frame = buildFrame(eatCmd, head, body);
      onInject(frame);
      autoEat.attempts += 1;
      autoEat.nextAt = now + 1500;
      autoEat.lastSentAt = now;
      autoEat.pendingUntil = now + 5000;
      autoEat.pendingGuid = guid;
      autoEat.preparedGuid = null;
      autoEat.quickbarRetries = 0;
      autoEat.lastError = null;
      dlog('eat', `sent eat cmd=${eatCmd} guid=${guid} rpc=${headState.rpcId}`);
      pushEvent('eat', `sent eat request (cmd ${eatCmd}, guid ${guid})`);
      ddecision('autoEat', 'sent eat request', `guid=${guid}`);
      return;
    }
    const pick = pickFoodCandidate(now);
    if (!pick) {
      const msg = 'no food item in bag (eat/cook once to resync)';
      const recentReject = autoEat.lastError && /^eat retcode /.test(autoEat.lastError)
        && now - (autoEat.lastRejectAt || 0) < 65000;
      if (!recentReject && autoEat.lastError !== msg) {
        autoEat.lastError = msg;
        dlog('eat', msg);
        pushEvent('eat', msg);
      }
      autoEat.nextAt = now + 1500;
      ddecision('autoEat', 'no food candidate', recentReject ? autoEat.lastError : `bag=${itemBag.size} quick=${quickFoodSlots.size}`);
      return;
    }
    const slot0 = quickFoodSlots.get(0);
    if (slot0 && slot0.guid === pick.guid) {
      autoEat.preparedGuid = pick.guid;
      autoEat.preparedAt = now;
      autoEat.quickbarAckAt = now; // already slot 0, no set needed
      autoEat.quickbarRetries = 0;
      autoEat.nextAt = 0;
      return;
    }
    // Server requires the food to be the active (slot 0) quickbar item.
    injectCommand(3932, buildQuickBarSetBody(pick.guid));
    autoEat.food = { ...(autoEat.food || {}), guid: pick.guid };
    autoEat.preparedGuid = pick.guid;
    autoEat.preparedAt = now;
    autoEat.quickbarAckAt = 0;
    autoEat.quickbarRetries = 0;
    autoEat.nextAt = now + 500;
    autoEat.lastError = null;
    dlog('eat', `set quickbar slot 0 -> ${pick.guid} (${pick.source})`, { pick });
    ddecision('autoEat', 'preparing quickbar slot 0', `${pick.guid} (${pick.source})`);
    pushEvent('eat', `set food quickbar slot 0 -> ${pick.guid} (${pick.source})`);
  };

  const cookFoodInBag = (cfg) => {
    if (cfg === null || cfg === undefined) return null;
    let total = 0;
    for (const it of itemBag.values()) {
      if (it && it.configId === Number(cfg) && it.count > 0) total += it.count;
    }
    return total;
  };

  // Reserve ingredients for as many portions as the bag actually allows.
  //
  // A learned batch is N portions and each portion needs its own ingredients.
  // The old code demanded the whole batch or gave up entirely, so a recipe that
  // wanted 5 Grass Carp would refuse to cook at all when only 1 was left - the
  // dish sat at 0 portions forever while the shop was full of fish. Now it cooks
  // as many complete portions as it can and says how many it managed.
  const pickCookIngredients = () => {
    const allocated = new Map(); // live bag guid -> count already reserved this request
    const sourceGroups = autoCook.mode === 'batch'
      ? (autoCook.groups.length ? autoCook.groups : [autoCook.ingredients])
      : [autoCook.ingredients];
    const outGroups = [];
    let shortOn = null;   // first ingredient that ran out
    let attempted = 0;

    for (const group of sourceGroups) {
      attempted += 1;
      const outGroup = [];
      let groupShort = null;

      for (const ing of group) {
        const need = Math.max(1, Math.floor(Number(ing.count) || 1));
        if (ing.configId === null || ing.configId === undefined) {
          const it = itemBag.get(ing.guid);
          if (it) ing.configId = it.configId;
        }
        const cfg = ing.configId !== null && ing.configId !== undefined ? Number(ing.configId) : null;
        let remaining = need;

        if (cfg !== null) {
          while (remaining > 0) {
            const cands = [];
            for (const it of itemBag.values()) {
              if (!it || it.count <= 0 || it.configId !== cfg) continue;
              const avail = it.count - (allocated.get(it.guid) || 0);
              if (avail <= 0) continue;
              cands.push({ it, avail });
            }
            if (!cands.length) break;
            cands.sort((a, b) => {
              // Prefer the learned stack while it still has stock, then the
              // fullest remaining stack of the same food.
              const ag = a.it.guid === ing.guid ? 0 : 1;
              const bg = b.it.guid === ing.guid ? 0 : 1;
              if (ag !== bg) return ag - bg;
              return (b.avail - a.avail) || ((b.it.at || 0) - (a.it.at || 0));
            });
            const pick = cands[0];
            const take = Math.min(remaining, pick.avail);
            allocated.set(pick.it.guid, (allocated.get(pick.it.guid) || 0) + take);
            outGroup.push({ guid: pick.it.guid, count: take });
            remaining -= take;
          }
        } else {
          const it = itemBag.get(ing.guid);
          if (it) {
            const avail = it.count - (allocated.get(it.guid) || 0);
            if (avail >= need) {
              allocated.set(it.guid, (allocated.get(it.guid) || 0) + need);
              outGroup.push({ guid: it.guid, count: need });
              remaining = 0;
            }
          } else if (!removedBagGuids.has(ing.guid)) {
            allocated.set(ing.guid, (allocated.get(ing.guid) || 0) + need);
            outGroup.push({ guid: ing.guid, count: need });
            remaining = 0;
          }
        }

        if (remaining > 0) {
          groupShort = cfg !== null
            ? `${foodNameOf(cfg)} (${cfg}) short ${remaining}`
            : `item ${ing.guid} short ${remaining}`;
          break;
        }
      }

      if (groupShort) {
        // This portion cannot be completed: undo nothing (we have not allocated
        // for it beyond the loop above) and stop adding portions.
        if (!shortOn) shortOn = groupShort;
        break;
      }
      outGroups.push(outGroup);
    }

    if (!outGroups.length) {
      return {
        ok: false,
        error: shortOn ? `not enough ingredients: ${shortOn}` : 'no ingredients available',
        wantedPortions: attempted,
        portions: 0,
      };
    }
    return {
      ok: true,
      groups: outGroups,
      pairs: outGroups.flat(),
      portions: outGroups.length,
      partial: outGroups.length < attempted,
      shortOn,
    };
  };

  // ---- Auto Cook: keep learned dishes stocked -------------------------
  // Preferred recipe: whatever the game calls "Catch of the Day" (the daily
  // special), else the most recently learned dish. Every learned recipe is
  // tracked so one dish running dry does not stop the others.
  const CATCH_OF_THE_DAY_NAMES = [/catch of the day/i, /daily special/i];
  const isCatchOfTheDayRecipe = (rec) => {
    const mealCfg = rec && rec.outputConfigId ? rec.outputConfigId : null;
    const name = mealCfg !== null ? foodNameOf(mealCfg) : '';
    const recipeName = dishNameOfRecipe(rec ? rec.recipeId : null);
    return CATCH_OF_THE_DAY_NAMES.some((re) => re.test(name) || re.test(recipeName));
  };
  const dishNameOfRecipe = (recipeId) => {
    if (recipeId === null || recipeId === undefined) return '';
    const rows = ENTITY_CFG[String(recipeId)];
    return (rows && rows[0] && rows[0][0]) || '';
  };
  const portionsOf = (rec) => {
    if (!rec) return 0;
    if (rec.outputConfigId === null || rec.outputConfigId === undefined) return null; // unknown
    return cookFoodInBag(rec.outputConfigId);
  };
  // Pick the dish that needs cooking: Catch of the Day first, then the fullest
  // stock, skipping recipes whose stove is not in this scene or ingredients
  // are missing.
  const pickCookRecipe = (now) => {
    const recs = [...(autoCook.recipes ? autoCook.recipes.values() : [])];
    if (!recs.length && autoCook.recipeId !== null && autoCook.groups.length) {
      recs.push({
        recipeId: autoCook.recipeId, cmd: autoCook.cmd, mode: autoCook.mode,
        wireStyle: autoCook.wireStyle, stoveGuid: autoCook.stoveGuid, sceneId: autoCook.sceneId,
        isFreeMode: autoCook.isFreeMode, hadFreeModeField: autoCook.hadFreeModeField,
        groups: autoCook.groups, ingredients: autoCook.ingredients,
        outputConfigId: autoCook.outputConfigId, outputCount: autoCook.outputCount,
      });
    }
    const usable = recs.filter((r) => {
      if (r.sceneId !== null && r.sceneId !== undefined
          && semantic.sceneId !== null && Number(r.sceneId) !== Number(semantic.sceneId)) return false;
      if (!r.groups || !r.groups.length) return false;
      return true;
    });
    if (!usable.length) return null;
    // Preferred first.
    const prefer = usable.filter((r) => isCatchOfTheDayRecipe(r));
    const pool = prefer.length ? prefer : usable;
    const reserve = Math.max(0, Number(autoCook.reserve) || 0);
    const needy = pool
      .map((r) => ({ r, have: portionsOf(r) }))
      .filter((x) => x.have === null || x.have <= reserve)
      .sort((a, b) => {
        // Lowest stock first; unknown stock (never cooked) at the front.
        if (a.have === null && b.have !== null) return -1;
        if (b.have === null && a.have !== null) return 1;
        return (a.have || 0) - (b.have || 0);
      });
    return needy.length ? needy[0].r : null;
  };

  // Force one more cook of a specific dish (or the preferred one) regardless of
  // current stock. Used by the CLI's `cook now` command.
  const requestCookNow = (recipeId = null) => {
    if (!autoCook.recipes || !autoCook.recipes.size) {
      return { ok: false, error: 'no recipe learned yet - cook one dish by hand once' };
    }
    const recs = [...autoCook.recipes.values()];
    let rec = null;
    if (recipeId !== null && recipeId !== undefined) {
      rec = recs.find((r) => Number(r.recipeId) === Number(recipeId)) || null;
      if (!rec) return { ok: false, error: `recipe ${recipeId} is not known` };
    } else {
      // Prefer Catch of the Day, else the lowest stock.
      rec = recs.find((r) => isCatchOfTheDayRecipe(r)) || recs[0];
    }
    if (!rec) return { ok: false, error: 'no usable recipe' };
    if (autoCook.pending) return { ok: false, error: 'a cook is already in progress' };
    if (rec.sceneId !== null && rec.sceneId !== undefined
        && semantic.sceneId !== null && Number(rec.sceneId) !== Number(semantic.sceneId)) {
      return { ok: false, error: `this dish is cooked in scene ${rec.sceneId}` };
    }
    // Switch the active recipe to the requested one.
    if (autoCook.recipeId !== rec.recipeId) {
      autoCook.recipeId = rec.recipeId;
      autoCook.cmd = rec.cmd;
      autoCook.mode = rec.mode;
      autoCook.wireStyle = rec.wireStyle;
      autoCook.stoveGuid = rec.stoveGuid;
      autoCook.sceneId = rec.sceneId !== undefined ? rec.sceneId : autoCook.sceneId;
      autoCook.isFreeMode = rec.isFreeMode;
      autoCook.hadFreeModeField = rec.hadFreeModeField;
      autoCook.groups = rec.groups;
      autoCook.ingredients = rec.groups.flat();
      autoCook.outputConfigId = rec.outputConfigId !== undefined ? rec.outputConfigId : null;
      autoCook.outputCount = rec.outputCount || 0;
    }
    autoCook.nextAt = 0;
    autoCook.lastError = null;
    // A forced cook must run even if the auto-cook toggle is currently off.
    const wasEnabled = autoCook.enabled;
    autoCook.enabled = true;
    try { autoCookTick(true); } catch (error) {
      autoCook.enabled = wasEnabled;
      autoCook.lastError = error.message;
      return { ok: false, error: error.message };
    }
    autoCook.enabled = wasEnabled;
    const ok = !!autoCook.pending || autoCook.lastError === null;
    return {
      ok,
      error: ok ? null : (autoCook.lastError || 'cook did not start'),
      recipeId: rec.recipeId,
      dish: dishNameOfRecipe(rec.recipeId) || null,
      meal: rec.outputConfigId ? foodNameOf(rec.outputConfigId) : null,
      portions: (rec.groups || []).length,
      pending: !!autoCook.pending,
    };
  };

  const autoCookTick = (force = false) => {
    if (!autoCook.enabled) { ddecision('autoCook', 'disabled'); return; }
    const now = Date.now();
    if (autoCook.cmd === null || autoCook.recipeId === null || !autoCook.ingredients.length) {
      autoCook.lastError = autoCook.lastError || 'cook meal once manually to learn the recipe';
      const msg = 'cook one dish manually once to learn the recipe request';
      if (autoCook.lastError !== msg) {
        autoCook.lastError = msg;
        dlog('cook', msg);
        pushEvent('cook', msg);
      }
      ddecision('autoCook', 'waiting for manual cook', 'no cook request learned yet');
      return;
    }
    if (autoRefresh.phase !== 'idle') { ddecision('autoCook', 'blocked by refresh phase', autoRefresh.phase); return; }
    if (sceneLoadBusy(now)) { ddecision('autoCook', 'scene loading'); return; }
    if (autoCook.pending) {
      if (now < autoCook.pendingUntil) {
        ddecision('autoCook', 'waiting for cook result', `${now - autoCook.pendingAt}ms`);
        return;
      }
      finishAutoCookAttempt(now, false, 'cook result timeout');
      return;
    }
    // Cooking requires the stove scene/entity where the manual cook happened.
    if (autoCook.sceneId !== null && semantic.sceneId !== null && semantic.sceneId !== autoCook.sceneId) {
      ddecision('autoCook', 'wrong scene', `cook learned in ${autoCook.sceneId}, current ${semantic.sceneId}`);
      return;
    }
    if (!autoCook.stovePos && autoCook.stoveGuid !== null) {
      const stoveEnt = entities.get(String(autoCook.stoveGuid));
      if (stoveEnt && typeof stoveEnt.x === 'number' && typeof stoveEnt.z === 'number') {
        autoCook.stovePos = { x: stoveEnt.x, y: stoveEnt.y, z: stoveEnt.z };
        stateDirty = true;
      }
    }
    if (autoCook.stovePos && playerPos && typeof playerPos.x === 'number' && typeof playerPos.z === 'number') {
      const dx = playerPos.x - autoCook.stovePos.x;
      const dz = playerPos.z - autoCook.stovePos.z;
      const dist = Math.sqrt(dx * dx + dz * dz);
      if (dist > 15) {
        ddecision('autoCook', 'too far from stove', `${dist.toFixed(1)}m away`);
        return;
      }
    }
    if (now < autoCook.nextAt) { ddecision('autoCook', 'cooldown', `${autoCook.nextAt - now}ms left`); return; }
    // Choose which dish to cook: Catch of the Day first, else any learned dish
    // whose stock is at or below the reserve. When forced, skip the stock check
    // and use the already-selected recipe.
    if (force) {
      ddecision('autoCook', 'forced cook', `recipe=${autoCook.recipeId}`);
    } else {
      const chosen = pickCookRecipe(now);
      if (!chosen) {
        ddecision('autoCook', 'all dishes stocked', `reserve=${autoCook.reserve}`);
        return;
      }
      if (chosen.recipeId !== autoCook.recipeId) {
        // Switch the active recipe to the one that needs cooking.
        dlog('cook', `auto cook switching to recipe ${chosen.recipeId} (${dishNameOfRecipe(chosen.recipeId) || 'dish'})`);
        autoCook.recipeId = chosen.recipeId;
        autoCook.cmd = chosen.cmd;
        autoCook.mode = chosen.mode;
        autoCook.wireStyle = chosen.wireStyle;
        autoCook.stoveGuid = chosen.stoveGuid;
        autoCook.sceneId = chosen.sceneId !== undefined ? chosen.sceneId : autoCook.sceneId;
        autoCook.isFreeMode = chosen.isFreeMode;
        autoCook.hadFreeModeField = chosen.hadFreeModeField;
        autoCook.groups = chosen.groups;
        autoCook.ingredients = chosen.groups.flat();
        autoCook.outputConfigId = chosen.outputConfigId !== undefined ? chosen.outputConfigId : null;
        autoCook.outputCount = chosen.outputCount || 0;
      }
    }
    if (typeof onInject !== 'function') { autoCook.lastError = 'no injector'; return; }
    const selection = pickCookIngredients();
    if (!selection.ok) {
      const msg = selection.error;
      if (autoCook.lastError !== msg) {
        autoCook.lastError = msg;
        dlog('cook', `waiting for ingredients: ${msg}`, undefined, 'warn');
        pushEvent('cook', msg);
      }
      autoCook.nextAt = now + 2000;
      ddecision('autoCook', 'missing ingredients', msg);
      return;
    }
    const parts = [];
    if (autoCook.mode === 'batch') {
      // CookFinishBatchReq: f1 stoveGuid, repeated f2 ingredientData, f3 recipeId, f4 freeMode
      parts.push(pbVarint(1, BigInt(autoCook.stoveGuid)));
      if (autoCook.wireStyle === 'direct') {
        for (const p of selection.pairs) {
          parts.push(pbMessage(2, [pbVarint(1, BigInt(p.guid)), pbVarint(2, p.count)]));
        }
      } else {
        for (const group of selection.groups) {
          const groupParts = [];
          for (const p of group) {
            groupParts.push(pbMessage(1, [pbVarint(1, BigInt(p.guid)), pbVarint(2, p.count)]));
          }
          if (groupParts.length) parts.push(pbMessage(2, groupParts));
        }
      }
      parts.push(pbVarint(3, autoCook.recipeId));
      if (autoCook.isFreeMode || autoCook.hadFreeModeField) {
        parts.push(pbVarint(4, autoCook.isFreeMode ? 1 : 0));
      }
    } else {
      for (const p of selection.pairs) {
        parts.push(pbMessage(1, [pbVarint(1, BigInt(p.guid)), pbVarint(2, p.count)]));
      }
      if (autoCook.isFreeMode || autoCook.hadFreeModeField) {
        parts.push(pbVarint(2, autoCook.isFreeMode ? 1 : 0));
      }
      parts.push(pbVarint(3, autoCook.recipeId));
      parts.push(pbVarint(4, BigInt(autoCook.stoveGuid)));
    }
    const body = Buffer.concat(parts);
    const res = injectCommand(autoCook.cmd, body);
    if (!res) { autoCook.lastError = 'no injector'; return; }
    // Aggregate repeated stack guids (batch portions share ingredient stacks).
    const needByGuid = new Map();
    for (const p of selection.pairs) {
      needByGuid.set(p.guid, (needByGuid.get(p.guid) || 0) + p.count);
    }
    const pendingPairs = [];
    const before = {};
    for (const [guid, count] of needByGuid) {
      pendingPairs.push({ guid, count });
      const it = itemBag.get(guid);
      before[guid] = it ? it.count : 0;
    }
    autoCook.attempts += 1;
    autoCook.pendingAt = now;
    autoCook.pendingUntil = now + 6000;
    autoCook.pending = {
      recipeId: autoCook.recipeId,
      stoveGuid: autoCook.stoveGuid,
      pairs: pendingPairs,
      groups: selection.groups.map((g) => g.map((p) => ({ ...p }))),
      before,
      rpcId: res.rpcId,
    };
    autoCook.nextAt = now + autoCook.intervalMs;
    autoCook.lastError = null;
    if (selection.partial) {
      autoCook.lastShortOn = selection.shortOn || null;
      pushEvent('cook', `only ${selection.groups.length} portion(s) possible: ${selection.shortOn}`);
    } else {
      autoCook.lastShortOn = null;
    }
    dlog('cook', `sent cook cmd=${autoCook.cmd} rpc=${res.rpcId} recipe=${autoCook.recipeId} stove=${autoCook.stoveGuid} groups=${selection.groups.length} pairs=${selection.pairs.map((p) => p.guid + 'x' + p.count).join(',')}`, {
      cmdId: autoCook.cmd, rpcId: res.rpcId, recipeId: autoCook.recipeId, groups: selection.groups, pairs: selection.pairs,
    });
    pushEvent('cook', `sent cook request recipe ${autoCook.recipeId} (${selection.groups.length} portions)`);
    ddecision('autoCook', 'sent cook request', `recipe=${autoCook.recipeId} groups=${selection.groups.length} pairs=${selection.pairs.length}`);
  };

  const injectCommand = (cmdId, body) => {
    if (typeof onInject !== 'function') return null;
    headState.rpcId += 1;
    headState.clientSequenceId += 1;
    const rpcId = headState.rpcId;
    const head = buildHead({
      rpcId,
      clientSequenceId: headState.clientSequenceId,
      sentMs: Date.now(),
    });
    const frame = buildFrame(Number(cmdId), head, body);
    dlog('inject', `cmd=${cmdId} rpc=${rpcId} len=${frame.length}${body && body.length ? ' body=' + Buffer.from(body).subarray(0, 24).toString('hex') : ''}`, {
      cmdId: Number(cmdId), rpcId, bytes: frame.length,
    });
    onInject(frame);
    return { cmdId: Number(cmdId), rpcId, bytes: frame.length };
  };

  const pickEnterRequest = (targetScene) => {
    const targetBody = targetScene !== null && targetScene !== undefined ? refreshBodies.get(targetScene) : null;
    const targetHex = targetBody ? targetBody.toString('hex') : null;
    const valid = (id, body) => id !== targetScene && body && body.toString('hex') !== targetHex;
    let aux = auxSceneId;
    if (aux === targetScene) aux = null;
    let enter = aux !== null ? refreshBodies.get(aux) : null;
    if (aux === null || !valid(aux, enter)) {
      aux = null;
      enter = null;
      // Prefer the well-known 10030 aux scene when it has a distinct body.
      if (valid(10030, refreshBodies.get(10030))) {
        aux = 10030;
        enter = refreshBodies.get(10030);
      } else {
        for (const [id, body] of refreshBodies) {
          if (valid(id, body)) { aux = id; enter = body; break; }
        }
      }
    }
    return enter ? { aux, body: enter } : null;
  };

  const pickReturnRequest = (targetScene) => {
    if (targetScene !== null && refreshBodies.has(targetScene)) return refreshBodies.get(targetScene);
    if (refreshBodies.has(10000040)) return refreshBodies.get(10000040);
    return null;
  };

  const refreshDelayMs = () => Math.max(500, Math.min(15000, Number(autoRefresh.delayMs) || 2000));
  const MAX_EMPTY_REFRESHES = 2;
  const finishRefresh = (now, message) => {
    autoRefresh.phase = 'idle';
    autoRefresh.completed += 1;
    autoRefresh.lastAt = now;
    autoRefresh.lastError = null;
    autoRefresh.emptySince = 0;
    if (creatures.size > 0) {
      autoRefresh.emptyRefreshes = 0;
      autoRefresh.paused = false;
      autoRefresh.nextAt = now + 900;
    } else {
      autoRefresh.emptyRefreshes += 1;
      // Escalating backoff: an unchanged, empty scene must not be reloaded in a
      // tight loop. Each consecutive empty cycle doubles the wait, up to a
      // minute, and the pause only happens once the backoff has had its chance.
      const backoff = Math.min(60000, Math.max(5000, refreshDelayMs()) * Math.pow(2, Math.min(6, autoRefresh.emptyRefreshes - 1)));
      autoRefresh.nextAt = now + backoff;
      if (autoRefresh.emptyRefreshes >= MAX_EMPTY_REFRESHES) {
        autoRefresh.paused = true;
        autoRefresh.lastError = `scene still empty after ${autoRefresh.emptyRefreshes} refreshes; paused until the scene changes`;
        message += ' (still empty; auto refresh paused)';
      } else {
        message += ` (still empty; retrying in ${Math.round(backoff / 1000)}s)`;
      }
    }
    dlog('refresh', message, { completed: autoRefresh.completed, emptyRefreshes: autoRefresh.emptyRefreshes, paused: autoRefresh.paused });
    pushEvent('refresh', message);
  };
  const pickSameSceneRequest = (scene) => {
    if (scene === null || scene === undefined) return null;
    return refreshBodies.get(scene) || null;
  };
  const startSwitchRefresh = (now, target, reason = '') => {
    if (target === null || target === undefined) return false;
    const req = pickEnterRequest(target);
    if (!req) return false;
    autoRefresh.targetScene = target;
    if (req.aux !== null && req.aux !== undefined) auxSceneId = req.aux;
    injectCommand(902, req.body);
    autoRefresh.phase = 'waiting_enter';
    autoRefresh.phaseAt = now;
    autoRefresh.attempts += 1;
    autoRefresh.emptySince = 0;
    autoRefresh.lastError = null;
    dlog('refresh', `start switch enter aux=${auxSceneId} target=${target}${reason ? ' (' + reason + ')' : ''}`, { aux: auxSceneId, target, reason });
    pushEvent('refresh', `refreshing scene ${target}: entering ${auxSceneId}${reason ? ' (' + reason + ')' : ''}`);
    return true;
  };
  // Same-scene full 5001 sync without switching scenes:
  // cmd 5026 (empty body) makes the server send a fresh SelfEnterSceneNotify
  // (5001 SceneAllData) for the current scene. Replaying cmd 902 for the
  // current scene is rejected by the server (903 retcode 582), so resync and
  // rapid 5001 use 5026 instead.
  const SAME_SCENE_SYNC_CMD = 5026;
  const SAME_SCENE_SYNC_BODY = Buffer.alloc(0);
  const startResyncRefresh = (now, target, reason = '') => {
    if (target === null || target === undefined) return false;
    sceneSyncPendingAt = now;
    // Start hiding scene-related s2c packets immediately: 5040/5041/5027 can
    // arrive BEFORE the fresh 5001 and would make the client show loading.
    stealthHide = true;
    stealthHideAt = now;
    injectCommand(SAME_SCENE_SYNC_CMD, SAME_SCENE_SYNC_BODY);
    autoRefresh.targetScene = target;
    autoRefresh.resyncSeq = sceneLoadSeq;
    autoRefresh.phase = 'waiting_resync';
    autoRefresh.phaseAt = now;
    autoRefresh.attempts += 1;
    autoRefresh.emptySince = 0;
    autoRefresh.lastError = null;
    dlog('refresh', `start resync scene=${target} seq=${autoRefresh.resyncSeq} cmd=${SAME_SCENE_SYNC_CMD}${reason ? ' (' + reason + ')' : ''}`, { target, reason, seq: autoRefresh.resyncSeq });
    pushEvent('refresh', `resyncing scene ${target} in place via cmd ${SAME_SCENE_SYNC_CMD}${reason ? ' (' + reason + ')' : ''}`);
    return true;
  };
  const startRefresh = (now, target, requestedMode, allowFallback = true) => {
    const mode = requestedMode === 'switch' || requestedMode === 'resync' ? requestedMode : autoRefresh.mode;
    if (mode === 'resync') {
      // Same-scene 5026 resync never switches scenes. Retry resync even after
      // a timeout instead of locking it out or falling back to an aux scene.
      if (startResyncRefresh(now, target)) return true;
      if (!allowFallback) return false;
    }
    return startSwitchRefresh(now, target, '');
  };

  const triggerRapidSync = (now, gapMs = null) => {
    if (typeof onInject !== 'function') { rapidSync.lastError = 'no injector'; return false; }
    const scene = semantic.sceneId;
    if (scene === null || scene === undefined) {
      if (rapidSync.lastError !== 'no current scene yet') {
        rapidSync.lastError = 'no current scene yet';
        pushEvent('sync', rapidSync.lastError);
      }
      rapidSync.nextAt = now + 1000;
      return false;
    }
    sceneSyncPendingAt = now;
    stealthHide = true;
    stealthHideAt = now;
    injectCommand(SAME_SCENE_SYNC_CMD, SAME_SCENE_SYNC_BODY);
    rapidSync.sent += 1;
    rapidSync.lastAt = now;
    rapidSync.waitingSeq = sceneLoadSeq;
    rapidSync.waitingAt = now;
    rapidSync.nextAt = now + (gapMs !== null
      ? Math.max(0, Math.round(Number(gapMs) || 0))
      : Math.max(0, Number(rapidSync.intervalMs) || 0));
    rapidSync.lastError = null;
    dlog('sync', `rapid trigger scene=${scene} sent=${rapidSync.sent} waitSeq=${rapidSync.waitingSeq}`, { scene, sent: rapidSync.sent, waitSeq: rapidSync.waitingSeq });
    return true;
  };

  // Aggressive same-scene 5001 loop: wait for the 5001 handshake to finish,
  // then immediately capture every available creature before replaying 902
  // again. This is the fastest safe cadence the client handshake supports.
  const rapidSyncTick = () => {
    if (!rapidSync.enabled) { ddecision('rapidSync', 'disabled'); return; }
    if (typeof onInject !== 'function') { rapidSync.lastError = 'no injector'; ddecision('rapidSync', 'no injector'); return; }
    const now = Date.now();
    if (autoRefresh.phase !== 'idle') {
      // Rapid sync supersedes any half-finished auto-refresh cycle.
      dlog('sync', `rapid cleared stale refresh phase=${autoRefresh.phase}`);
      autoRefresh.phase = 'idle';
      autoRefresh.emptySince = 0;
      autoRefresh.targetScene = null;
    }
    if (sceneLoadBusy(now)) { ddecision('rapidSync', 'scene loading'); return; }
    if (!keyReady) { ddecision('rapidSync', 'waiting for game login/session key'); return; }
    if (semantic.sceneId === null) { ddecision('rapidSync', 'no current scene yet'); return; }
    if (rapidSync.waitingAt) {
      if (sceneLoadSeq > rapidSync.waitingSeq) {
        rapidSync.completed += 1;
        rapidSync.waitingSeq = 0;
        rapidSync.waitingAt = 0;
        // Track how many reloads in a row produced no creatures at all.
        const live = [...creatures.values()].filter((c) => c.kind !== 'shell'
          && c.x !== null && c.z !== null);
        rapidSync.emptyRuns = live.length ? 0 : (rapidSync.emptyRuns || 0) + 1;
        dlog('sync', `rapid round completed (seq=${sceneLoadSeq})`, { completed: rapidSync.completed });
      } else if (now - rapidSync.waitingAt > 3500) {
        rapidSync.failures += 1;
        rapidSync.waitingSeq = 0;
        rapidSync.waitingAt = 0;
        rapidSync.lastError = 'no fresh 5001 within 3500ms';
        rapidSync.nextAt = now + 1000;
        clearStealth('rapid sync timeout');
        dlog('sync', rapidSync.lastError, { seq: sceneLoadSeq, sent: rapidSync.sent, failures: rapidSync.failures });
        pushEvent('sync', rapidSync.lastError);
        ddecision('rapidSync', 'waiting for 5001 timed out');
        return;
      } else {
        ddecision('rapidSync', 'waiting for fresh 5001', `waitSeq=${rapidSync.waitingSeq} curSeq=${sceneLoadSeq} age=${now - rapidSync.waitingAt}ms`);
        return;
      }
    }
    // Do not reload forever when capture cannot proceed: a stalled capture
    // template or an empty stamina bar needs a manual catch / food, not a new scene.
    // Rapid scene reload is part of the capture loop only. With auto capture off
    // it would reload the scene forever every 1.5s (and kick the player offline).
    if (!autoCapture.enabled) { ddecision('rapidSync', 'auto capture off', 'rapid reload waits for capture'); return; }
    if (autoCapture.templateStale) {
      ddecision('rapidSync', 'capture template stale', 'waiting for manual catch');
      return;
    }
    if (semantic.staminaPoints !== null && semantic.staminaPoints < 2) {
      ddecision('rapidSync', 'no stamina', 'waiting to eat');
      return;
    }
    // Reloads are not free: each one is a full scene re-request. The capture
    // governor keeps attacks fast, but the scene reload gets its own floor so a
    // 0ms interval cannot turn into a continuous reload loop.
    const reloadGap = Math.max(RAPID_SYNC_MIN_RELOAD_MS, Math.max(0, Number(rapidSync.intervalMs) || 0));
    if (now < rapidSync.nextAt) { ddecision('rapidSync', 'gap wait', `${rapidSync.nextAt - now}ms left`); return; }
    if (autoCapture.enabled) {
      autoCaptureTick();
      if (autoCapture.pendings.size > 0 || autoCapture.pending) {
        const p = autoCapture.pending || [...autoCapture.pendings.values()][0];
        ddecision('rapidSync', 'blocked by pending capture', `${p.name || p.guid}`);
        return;
      }
      // Only reload the scene once every creature in it has been dealt with.
      // Reloading while creatures remain threw away live targets and started a
      // continuous "refreshing scene" loop that captured nothing.
      const capturable = [...creatures.values()].filter((c) => c.kind !== 'shell'
        && c.x !== null && c.z !== null);
      const retryMs = Math.max(2000, autoCapture.governorMs * 8);
      const stillWorthAttacking = capturable.filter((c) => {
        if (autoCapture.pendings.has(String(c.guid))) return true;
        if (captureBlockReason(c)) return false;
        const lastTry = attempted.get(String(c.guid)) || 0;
        if (!lastTry) return true; // fresh creature never attempted yet: still worth attacking
        return now - lastTry < retryMs;
      });
      if (stillWorthAttacking.length > 0) {
        ddecision('rapidSync', 'creatures remain', `${stillWorthAttacking.length}/${capturable.length} left`);
        return;
      }
    }
    // A reload that keeps coming back empty is not making progress. Space those
    // out instead of re-requesting the scene every 1.5s forever.
    if (rapidSync.emptyRuns >= RAPID_SYNC_EMPTY_BACKOFF_AFTER) {
      const extra = Math.min(30000, reloadGap * Math.pow(2, Math.min(5,
        rapidSync.emptyRuns - RAPID_SYNC_EMPTY_BACKOFF_AFTER)));
      if (now - (rapidSync.lastAt || 0) < extra) {
        ddecision('rapidSync', 'empty-scene backoff',
          `${rapidSync.emptyRuns} empty reloads, waiting ${Math.ceil((extra - (now - (rapidSync.lastAt || 0))) / 1000)}s`);
        return;
      }
    }
    if (triggerRapidSync(now, reloadGap)) ddecision('rapidSync', 'sent 5026 resync', `sent=${rapidSync.sent} gap=${reloadGap}ms`);
  };

  const autoRefreshTick = () => {
    if (rapidSync.enabled) {
      if (autoRefresh.phase !== 'idle') {
        dlog('refresh', `auto refresh phase=${autoRefresh.phase} reset because rapid sync is on`);
        autoRefresh.phase = 'idle';
        autoRefresh.emptySince = 0;
        autoRefresh.targetScene = null;
      }
      ddecision('autoRefresh', 'rapid sync owns scene');
      return;
    }
    if (typeof onInject !== 'function') { ddecision('autoRefresh', 'no injector'); return; }
    const now = Date.now();
    const scene = semantic.sceneId;
    const target = lastCreatureSceneId;

    if (autoRefresh.phase === 'waiting_resync') {
      const tgt = autoRefresh.targetScene;
      if (sceneLoadSeq > autoRefresh.resyncSeq && scene === tgt) {
        if (sceneLoadBusy(now)) { ddecision('autoRefresh', 'waiting_resync: scene loading', `seq=${sceneLoadSeq}`); return; }
        if (sceneReadyAt && now - sceneReadyAt < 400) { ddecision('autoRefresh', 'waiting_resync: settle after 5015', `${now - sceneReadyAt}ms`); return; }
        finishRefresh(now, `scene ${scene} resynced in place`);
        ddecision('autoRefresh', 'resync complete', `scene=${scene}`);
        return;
      }
      if (now - autoRefresh.phaseAt > 7000) {
        autoRefresh.failures += 1;
        autoRefresh.resyncFailedAt = now;
        autoRefresh.lastError = 'same-scene resync timed out';
        dlog('refresh', `waiting_resync timed out after ${now - autoRefresh.phaseAt}ms (seq=${autoRefresh.resyncSeq}/${sceneLoadSeq} scene=${scene}/${tgt}); retrying resync`, {
          resyncSeq: autoRefresh.resyncSeq, sceneLoadSeq, scene, tgt,
        });
        clearStealth('resync timeout retry');
        pushEvent('refresh', autoRefresh.lastError);
        autoRefresh.phase = 'idle';
        autoRefresh.emptySince = 0;
        autoRefresh.nextAt = now + 250;
      } else {
        ddecision('autoRefresh', 'waiting_resync', `seq=${autoRefresh.resyncSeq}/${sceneLoadSeq} scene=${scene}/${tgt} age=${now - autoRefresh.phaseAt}ms`);
      }
      return;
    }
    if (autoRefresh.phase === 'waiting_enter') {
      if (scene !== null && scene !== autoRefresh.targetScene) {
        autoRefresh.phase = 'settle_enter';
        autoRefresh.phaseAt = now;
        dlog('refresh', `entered aux scene ${scene}, returning to ${autoRefresh.targetScene}`);
        pushEvent('refresh', `entered scene ${scene}, returning to ${autoRefresh.targetScene}`);
      } else if (now - autoRefresh.phaseAt > 6000) {
        autoRefresh.phase = 'idle';
        autoRefresh.failures += 1;
        autoRefresh.nextAt = now + 5000;
        autoRefresh.lastError = 'scene refresh enter timed out';
        dlog('refresh', 'waiting_enter timed out', { phaseAt: autoRefresh.phaseAt, target: autoRefresh.targetScene, scene });
        pushEvent('refresh', 'scene refresh enter timed out');
      } else {
        ddecision('autoRefresh', 'waiting_enter', `target=${autoRefresh.targetScene} scene=${scene} age=${now - autoRefresh.phaseAt}ms`);
      }
      return;
    }
    if (autoRefresh.phase === 'settle_enter') {
      if (now - autoRefresh.phaseAt < 600) { ddecision('autoRefresh', 'settle_enter', `${now - autoRefresh.phaseAt}ms/600ms`); return; }
      if (sceneLoadBusy(now)) { ddecision('autoRefresh', 'settle_enter: scene loading'); return; }
      if (sceneReadyAt && now - sceneReadyAt < 500) { ddecision('autoRefresh', 'settle_enter: settle 5015', `${now - sceneReadyAt}ms`); return; }
      const body = pickReturnRequest(autoRefresh.targetScene);
      if (!body) {
        autoRefresh.phase = 'idle';
        autoRefresh.failures += 1;
        autoRefresh.nextAt = now + 5000;
        autoRefresh.lastError = 'no return request for scene ' + autoRefresh.targetScene;
        dlog('refresh', autoRefresh.lastError);
        pushEvent('refresh', autoRefresh.lastError);
        return;
      }
      autoRefresh.resyncSeq = sceneLoadSeq;
      injectCommand(902, body);
      autoRefresh.phase = 'waiting_return';
      autoRefresh.phaseAt = now;
      dlog('refresh', `sent return 902 target=${autoRefresh.targetScene} seq=${autoRefresh.resyncSeq}`, { target: autoRefresh.targetScene, body: Buffer.from(body).toString('hex') });
      pushEvent('refresh', `sent return request to scene ${autoRefresh.targetScene}`);
      return;
    }
    if (autoRefresh.phase === 'waiting_return') {
      if (scene === autoRefresh.targetScene && sceneLoadSeq > autoRefresh.resyncSeq) {
        if (sceneLoadBusy(now)) { ddecision('autoRefresh', 'waiting_return: scene loading'); return; }
        if (sceneReadyAt && now - sceneReadyAt < 400) { ddecision('autoRefresh', 'waiting_return: settle after 5015', `${now - sceneReadyAt}ms`); return; }
        finishRefresh(now, `scene ${scene} refreshed`);
        ddecision('autoRefresh', 'switch refresh complete', `scene=${scene}`);
      } else if (now - autoRefresh.phaseAt > 6000) {
        autoRefresh.phase = 'idle';
        autoRefresh.failures += 1;
        autoRefresh.nextAt = now + 2500;
        autoRefresh.lastError = 'scene refresh return timed out';
        dlog('refresh', 'waiting_return timed out', { phaseAt: autoRefresh.phaseAt, target: autoRefresh.targetScene, scene, seq: autoRefresh.resyncSeq, sceneLoadSeq });
        pushEvent('refresh', 'scene refresh return timed out');
      } else {
        ddecision('autoRefresh', 'waiting_return', `target=${autoRefresh.targetScene} scene=${scene} seq=${autoRefresh.resyncSeq}/${sceneLoadSeq} age=${now - autoRefresh.phaseAt}ms`);
      }
      return;
    }

    // idle: only auto-refresh while auto capture is on and every creature is gone
    if (!autoRefresh.enabled) { ddecision('autoRefresh', 'disabled'); autoRefresh.emptySince = 0; return; }
    if (!autoCapture.enabled) { ddecision('autoRefresh', 'auto capture is off'); autoRefresh.emptySince = 0; return; }
    if (sceneLoadBusy(now)) { ddecision('autoRefresh', 'scene loading'); autoRefresh.emptySince = 0; return; }
    if (sceneReadyAt && now - sceneReadyAt < 400) { ddecision('autoRefresh', 'settle 5015', `${now - sceneReadyAt}ms`); autoRefresh.emptySince = 0; return; }
    if (autoCapture.pending || creatures.size > 0) {
      ddecision('autoRefresh', 'creatures remain / capture pending', `creatures=${creatures.size} pending=${!!autoCapture.pending}`);
      autoRefresh.emptySince = 0;
      if (creatures.size > 0 && (autoRefresh.paused || autoRefresh.emptyRefreshes)) {
        autoRefresh.emptyRefreshes = 0;
        autoRefresh.paused = false;
        autoRefresh.nextAt = 0;
      }
      return;
    }
    if (autoRefresh.paused) {
      ddecision('autoRefresh', 'paused after empty refreshes', `count=${autoRefresh.emptyRefreshes}`);
      return;
    }
    if (now < autoRefresh.nextAt) { ddecision('autoRefresh', 'nextAt cooldown', `${autoRefresh.nextAt - now}ms`); return; }
    if (scene === null || target === null) { ddecision('autoRefresh', 'scene/target unknown', `scene=${scene} target=${target}`); autoRefresh.emptySince = 0; return; }
    const delay = refreshDelayMs();

    // already in the small scene (e.g. previous return was dropped): just go back
    if (scene !== target) {
      if (scene !== auxSceneId) { ddecision('autoRefresh', 'in unknown scene', `scene=${scene} target=${target} aux=${auxSceneId}`); autoRefresh.emptySince = 0; return; }
      const body = pickReturnRequest(target);
      if (!body) { ddecision('autoRefresh', 'no return body', `target=${target}`); return; }
      if (!autoRefresh.emptySince) autoRefresh.emptySince = now;
      if (now - autoRefresh.emptySince < delay) { ddecision('autoRefresh', 'in aux scene, empty delay', `${now - autoRefresh.emptySince}ms/${delay}ms`); return; }
      autoRefresh.resyncSeq = sceneLoadSeq;
      injectCommand(902, body);
      autoRefresh.targetScene = target;
      autoRefresh.phase = 'waiting_return';
      autoRefresh.phaseAt = now;
      autoRefresh.attempts += 1;
      autoRefresh.emptySince = 0;
      dlog('refresh', `returning from aux scene ${scene} to ${target}`, { body: Buffer.from(body).toString('hex') });
      pushEvent('refresh', `returning from scene ${scene} to ${target}`);
      return;
    }

    if (!autoRefresh.emptySince) autoRefresh.emptySince = now;
    if (now - autoRefresh.emptySince < delay) { ddecision('autoRefresh', 'empty delay', `${now - autoRefresh.emptySince}ms/${delay}ms`); return; }
    const started = startRefresh(now, target, autoRefresh.mode);
    if (!started) {
      autoRefresh.lastError = 'no scene refresh request learned yet';
      autoRefresh.nextAt = now + 10000;
      dlog('refresh', autoRefresh.lastError, { mode: autoRefresh.mode, target });
    }
  };

  function markKeyDecoded() {
    framesWithKey += 1;
    keyFailures = 0;
    if (!keyReady && key && framesWithKey >= KEY_READY_MIN_FRAMES) keyReady = true;
  }
  function resetKeyProgress() {
    framesWithKey = 0;
    keyFailures = 0;
    keyReady = false;
  }
  function setActiveKey(nextKey) {
    if (!nextKey || !nextKey.length) return;
    key = Buffer.from(nextKey);
    activeKeyC2S = key;
    activeKeyS2C = key;
    resetKeyProgress();
  }
  function setKeys(next = {}) {
    const k1 = next.key1 || next.key || null;
    if (k1 && k1.length) key = Buffer.from(k1);
    key2 = next.key2 && next.key2.length ? Buffer.from(next.key2) : null;
    if (next.flag !== undefined) keyFlag = next.flag;
    activeKeyC2S = key;
    activeKeyS2C = key;
    resetKeyProgress();
  }
  function extractTrafficKey(fields) {
    if (!fields || !fields.length) return null;
    const tryEntry = (e) => {
      if (!e || e.w !== 2 || !e.raw || e.raw.length < 5000 || e.raw.length > 6200) return null;
      let text = e.raw.toString('ascii').replace(/\s+/g, '');
      if (!text || !/^[A-Za-z0-9+/=]+$/.test(text)) return null;
      try {
        const buf = Buffer.from(text, 'base64');
        if (buf.length === 4096) return buf;
      } catch { /* ignore */ }
      return null;
    };
    const f25 = pfields(fields, 25);
    for (const e of f25) { const k = tryEntry(e); if (k) return k; }
    for (const e of fields) { if (e.f === 25) continue; const k = tryEntry(e); if (k) return k; }
    return null;
  }
  function maybeLearnTrafficKey(direction, frame) {
    if (direction !== 's2c' || !frame || frame.cmdId !== 102) return null;
    let fields = null;
    try { fields = parseDeep(frame.body); } catch { return null; }
    const nextKey = extractTrafficKey(fields);
    if (!nextKey) return null;
    if (derivedKey && derivedKey.equals(nextKey)) return nextKey;
    derivedKey = nextKey;
    key = derivedKey;
    activeKeyC2S = derivedKey;
    activeKeyS2C = derivedKey;
    framesWithKey = Math.max(framesWithKey, 1); keyFailures = 0;
    log('[decoder] derived session key K0 from cmd 102 field 25 (' + derivedKey.length + 'B)');
    pushEvent('key', 'derived session key K0 from server key-delivery message');
    if (typeof options.onKeyDerived === 'function') { try { options.onKeyDerived(derivedKey); } catch { /* ignore */ } }
    return nextKey;
  }

  function tryDecodeMessage(rawMessage, candidate) {
    const plain = candidate ? xorKeystream(rawMessage, candidate) : rawMessage;
    const frame = findFrame(plain);
    return frame ? { frame, message: plain } : null;
  }

  function handle(direction, info) {
    lastGamePacketAt = Date.now();
    if (direction === 's2c') suppressServerPacket = false;
    const stream = streams[direction];
    const peer = streams[direction === 'c2s' ? 's2c' : 'c2s'];
    const messages = stream.feed(info.payload, peer);
    for (const rawMessage of messages) {
      const activeDirKey = direction === 'c2s' ? activeKeyC2S : activeKeyS2C;
      let decoded = tryDecodeMessage(rawMessage, activeDirKey);
      if (!decoded) {
        const candidates = [];
        for (const cand of [key, key2, derivedKey, bootstrapKey]) {
          if (cand && cand !== activeDirKey && !candidates.includes(cand)) candidates.push(cand);
        }
        for (const cand of candidates) {
          const attempt = tryDecodeMessage(rawMessage, cand);
          if (attempt) {
            decoded = attempt;
            if (direction === 'c2s') activeKeyC2S = cand; else activeKeyS2C = cand;
            if (verbose) log('[decoder] switched ' + direction + ' key candidate after decode failure');
            break;
          }
        }
      }
      if (!decoded) {
        keyFailures += 1;
        if (keyFailures >= KEY_FAILURE_LIMIT) keyReady = false;
        semantic.opaqueSync += 1;
        counters.opaqueSync = semantic.opaqueSync;
        counters.keyFailures = keyFailures;
        counters.keyReady = keyReady;
        if (verbose) log(`[decoder] ${direction} opaque ${rawMessage.length}B ${rawMessage.subarray(0, 24).toString('hex')}`);
        continue;
      }
      markKeyDecoded();
      const message = decoded.message;
      const frame = decoded.frame;
      maybeLearnTrafficKey(direction, frame);
      counters.gameFrames += 1;
      const cmd = String(frame.cmdId);
      counters.commands[cmd] = (counters.commands[cmd] || 0) + 1;
      try { observeCookPacket(direction, frame); } catch (error) {
        if (debugInfo.enabled) dlog('cook', `observe failed: ${error.message}`, undefined, 'warn');
      }
      const isSceneCmd = (frame.cmdId >= 5000 && frame.cmdId < 5100) || frame.cmdId === 902 || frame.cmdId === 903;
      if (debugInfo.enabled && (debugInfo.tracePackets
          || (isSceneCmd && frame.cmdId !== 5001 && frame.cmdId !== 5015 && frame.cmdId !== 5017 && frame.cmdId !== 5018))) {
        const traceFields = decodeMessage(frame.body) || [];
        const cookTraceCmd = frame.cmdId === 3935 || frame.cmdId === 3936
          || (frame.cmdId >= 3931 && frame.cmdId <= 3936)
          || frame.cmdId === 3902 || frame.cmdId === 1631 || frame.cmdId === 1619 || frame.cmdId === 1620;
        dlog('frame', `${direction} cmd=${cmd} body=${frame.bodyLen}B head=${frame.headLen}B ${summarize(traceFields, 10)}`, {
          dir: direction, cmdId: frame.cmdId, bodyLen: frame.bodyLen,
          body: frame.bodyLen <= (cookTraceCmd ? 512 : 64) ? frame.body.toString('hex') : undefined,
        });
      }
      // Note: some bodies are not plain protobuf (e.g. cmd 5001 is a "ZSTD"
      // container), so semantic extraction runs even when the cheap summary
      // parser cannot list fields.
      // Suppress scene-related server packets while a stealth resync is in
      // flight -- including empty-body ones that skip applySemantic below.
      if (direction === 's2c' && stealthHide) {
        if (Date.now() - stealthHideAt > 6000) stealthHide = false;
        else if (frame.cmdId !== 5012 && frame.cmdId !== 5017 && frame.cmdId !== 5018
            && ((frame.cmdId >= 5000 && frame.cmdId < 5100) || frame.cmdId === 903)) {
          suppressServerPacket = true;
        }
      }
      const fields = decodeMessage(frame.body) || [];
      // An empty body is a valid complete protobuf message (all fields at
      // their defaults, e.g. cmd 124/2406 acks), not a decode error. Only
      // count real parse failures as decodeErrors/unhandled commands.
      if (!fields.length && frame.bodyLen > 0 && !SEMANTIC_CMDS.has(frame.cmdId)) {
        counters.decodeErrors += 1;
        counters.unhandledCommands[cmd] = (counters.unhandledCommands[cmd] || 0) + 1;
        continue;
      }
      const head = decodeHead(frame.head);
      if (direction === 'c2s' && head) {
        if (typeof head.clientSequenceId === 'number' && head.clientSequenceId > headState.clientSequenceId) {
          headState.clientSequenceId = head.clientSequenceId;
        }
        if (typeof head.rpcId === 'number' && head.rpcId > headState.rpcId) headState.rpcId = head.rpcId;
      }
      const entry = {
        at: Date.now(),
        dir: direction,
        cmdId: frame.cmdId,
        cmdName: cmdName(frame.cmdId),
        headLen: frame.headLen,
        bodyLen: frame.bodyLen,
        head,
        fields,
        body: frame.body,
      };
      try { applySemantic(direction, frame); } catch (error) {
        if (verbose) log(`[decoder] semantic ${cmd} failed: ${error.message}`);
      }
      stateDirty = true;
      entry.entities = entities.size;
      entry.creatures = creatures.size;
      recentFrames.push(entry);
      if (recentFrames.length > 200) recentFrames.shift();
      if (verbose) {
        const nm = cmdName(frame.cmdId);
        log(`[decoder] ${direction} ${nm ? nm + ' ' : ''}cmd=${frame.cmdId} body=${frame.bodyLen}B head=${frame.headLen}B ${summarize(fields, 12)}`);
      }
      if (onFrame) { try { onFrame(entry); } catch { /* analysis hook errors ignored */ } }
    }
    syncStats();
  }

  function syncStats() {
    counters.kcpPackets = streams.c2s.stats.packets + streams.s2c.stats.packets;
    counters.kcpMessages = streams.c2s.stats.messages + streams.s2c.stats.messages;
    counters.kcpPending = streams.c2s.stats.pending + streams.s2c.stats.pending;
    counters.kcpResyncs = streams.c2s.stats.resyncs + streams.s2c.stats.resyncs;
    counters.kcpAckSkips = streams.c2s.stats.ackSkips + streams.s2c.stats.ackSkips;
  }

  // ---- auto gather / auto water engine ------------------------------
  // Actions are learned from the real client. 943 (pickup) and 3601 (harvest)
  // are synthesized; 992 (tool interaction) and 1619 (watering can) carry
  // signatures that must be replayed. Every manual use refreshes the learned
  // action, and rejected 992 variants are demoted so another is tried.
  const GATHER_CATEGORIES = new Set(['drop', 'shell', 'plant', 'tree', 'mineral', 'chest', 'mound']);

  const readVarintList = (fields, fieldNo) => {
    const out = [];
    for (const e of pfields(fields, fieldNo)) {
      if (e.w === 0 && e.v !== undefined) { out.push(BigInt(e.v)); continue; }
      if (e.w !== 2 || !e.raw) continue;
      let pos = 0;
      while (pos < e.raw.length) {
        const v = readVarintBig(e.raw, pos);
        if (!v) break;
        pos = v.pos;
        out.push(v.value);
      }
    }
    return out;
  };

  const learnWaterTemplate = (body) => {
    try {
      const root = parseDeep(body);
      const detail = pfield(root, 101);
      if (!detail || !detail.m) return false;
      const targets = readVarintList(detail.m, 1);
      const itemGuid = varintBigOf(pfield(root, 1));
      if (!targets.length || itemGuid === null) return false;
      const itemNum = numOf(pfield(root, 2), 1);
      const itemF3 = numOf(pfield(root, 3), 2);
      autoWater.itemGuid = itemGuid.toString();
      autoWater.itemNum = itemNum || 1;
      autoWater.itemF3 = itemF3 === null ? 2 : itemF3;
      autoWater.templateHex = body.toString('hex');
      autoWater.learnedAt = Date.now();
      autoWater.lastError = null;
      if (autoGather.learn.category === 'water') {
        autoGather.learn.done = 'water';
        autoGather.learn.category = null;
      }
      stateDirty = true;
      dlog('water', `learned watering action (item ${autoWater.itemGuid}, ${targets.length} target(s))`, { itemGuid: autoWater.itemGuid, targets: targets.map(String) });
      pushGatherLog({ ok: true, status: 'learned', name: 'watering can', guid: '', detail: `watering learned (${targets.length} target sample)` });
      return true;
    } catch { return false; }
  };

  const markGatherTemplateResult = (key, ok) => {
    if (!key) return;
    const category = key.slice(0, key.lastIndexOf(':'));
    const list = autoGather.actions.get(category);
    if (!list) return;
    const tpl = list.find((t) => t.key === key);
    if (!tpl) return;
    if (ok) tpl.wins += 1;
    else tpl.losses += 1;
    tpl.at = Date.now();
    stateDirty = true;
  };

  const learnGatherTemplate = (cmd, body) => {
    try {
      if (cmd === 1619) {
        if (pfield(parseDeep(body), 101)) learnWaterTemplate(body);
        return;
      }
      const root = parseDeep(body);
      let guids = [];
      if (cmd === 990) {
        guids = readVarintList(root, 1);
      } else {
        const g = varintBigOf(pfield(root, 1));
        if (g !== null) guids.push(g);
      }
      if (!guids.length) return;
      const g0 = guids[0].toString();
      const node = gatherNodes.get(g0);
      let category = node ? node.category : null;
      if (autoGather.learn.category && autoGather.learn.category !== 'water') category = autoGather.learn.category;
      if (!category) {
        if (cmd === 943) category = node?.category === 'shell' ? 'shell' : 'drop';
        else if (cmd === 3601) category = 'plant';
        // A 992 for an untracked entity cannot be classified; ignore it rather
        // than polluting a generic bucket that might be replayed on trees.
      }
      if (!category || !GATHER_CATEGORIES.has(category)) return;

      let sig = { slot: null, tag: null, check: null };
      if (cmd === 992) {
        const slot = numOf(pfield(root, 2));
        const tag = numOf(pfield(root, 3));
        const check = varintBigOf(pfield(root, 5));
        if (slot === null || tag === null || check === null) return;
        sig = { slot, tag, check: check.toString() };
      }
      const sigText = cmd === 992 ? `992|${sig.slot}|${sig.tag}|${sig.check}` : `${cmd}`;
      const key = category + ':' + sigText;
      const list = autoGather.actions.get(category) || [];
      const existing = list.find((t) => t.key === key);
      const hex = body.toString('hex');
      if (existing) {
        existing.bodyHex = hex;
        existing.targetGuid = g0;
        existing.at = Date.now();
        existing.wins = 0;
        existing.losses = 0;
      } else {
        list.unshift({
          key, cmd, category, sig, bodyHex: hex, targetGuid: g0,
          at: Date.now(), wins: 0, losses: 0,
        });
        while (list.length > 8) list.pop();
      }
      autoGather.actions.set(category, list);
      if (cmd === 992) autoGather.verbatim.set(g0, hex);

      const armed = autoGather.learn.category === category;
      if (armed) {
        autoGather.learn.done = category;
        autoGather.learn.category = null;
        autoGather.lastError = null;
      }
      stateDirty = true;
      dlog('gather', `learned ${cmdName(cmd) || cmd} for ${category} (guid ${g0})${armed ? ' [learn run]' : ''}`);
      pushGatherLog({ ok: true, status: 'learned', name: cmdName(cmd) || String(cmd), guid: g0, detail: `${category} action learned` });
    } catch { /* malformed gather request */ }
  };

  // Replace the first varint field `fieldNo` in a raw protobuf body. This is a
  // byte-level splice: every other field (including fixed32/64 values and big
  // u64 guids that lose precision when parsed) is preserved verbatim.
  const substituteVarintField = (bodyHex, fieldNo, valueBig) => {
    const buf = Buffer.from(bodyHex, 'hex');
    const parts = [];
    let pos = 0;
    let done = false;
    while (pos < buf.length) {
      const tag = readVarintBig(buf, pos);
      if (!tag) break;
      const field = Number(tag.value / 8n);
      const wire = Number(tag.value % 8n);
      if (!done && field === fieldNo && wire === 0) {
        const v = readVarintBig(buf, tag.pos);
        if (!v) break;
        parts.push(pbVarint(fieldNo, valueBig));
        pos = v.pos;
        done = true;
        continue;
      }
      parts.push(buf.subarray(pos, tag.pos)); // tag bytes
      if (wire === 0) {
        const v = readVarintBig(buf, tag.pos);
        if (!v) break;
        parts.push(buf.subarray(tag.pos, v.pos));
        pos = v.pos;
      } else if (wire === 5) {
        if (tag.pos + 4 > buf.length) break;
        parts.push(buf.subarray(tag.pos, tag.pos + 4));
        pos = tag.pos + 4;
      } else if (wire === 1) {
        if (tag.pos + 8 > buf.length) break;
        parts.push(buf.subarray(tag.pos, tag.pos + 8));
        pos = tag.pos + 8;
      } else if (wire === 2) {
        const l = readVarintBig(buf, tag.pos);
        if (!l) break;
        const end = l.pos + Number(l.value);
        if (end > buf.length) break;
        parts.push(buf.subarray(tag.pos, end));
        pos = end;
      } else {
        break;
      }
    }
    return Buffer.concat(parts);
  };

  const distanceToNode = (n) => {
    if (n.x === null || n.z === null) return Infinity;
    if (!playerPos || typeof playerPos.x !== 'number') return 0;
    return Math.hypot(n.x - playerPos.x, n.z - playerPos.z);
  };

  const GATHER_RETRY_MS = 6000; // per-node cooldown after one attempt

  const setGatherLearnError = (category) => {
    const hint = {
      tree: 'chop one tree manually in game (or use Learn > Chop tree)',
      mineral: 'mine one deposit manually in game (or use Learn > Mine ore)',
      chest: 'open one chest manually in game (or use Learn > Open chest)',
      plant: 'pick one flower manually in game (or use Learn > Pick flower)',
      mound: 'dig one mound manually in game',
    }[category] || `perform one ${category} gather manually in game`;
    const msg = `no ${category} action learned yet - ${hint}`;
    if (autoGather.lastError !== msg) {
      autoGather.lastError = msg;
      dlog('gather', msg);
    }
  };

  const finishGatherPending = (status) => {
    const pg = autoGather.pending;
    if (!pg) return;
    autoGather.pending = null;
    autoGather.nextAt = Date.now();
    autoGather.lastError = null;
    if (status === 'picked') autoGather.picked += 1;
    else if (status === 'chopped') autoGather.chopped += 1;
    else if (status === 'harvested') autoGather.harvested += 1;
    gatherNodes.delete(pg.guid);
    gatherAttempted.delete(pg.guid);
    stateDirty = true;
    dlog('gather', `${status} ${pg.name || pg.guid} (guid ${pg.guid})`);
    pushGatherLog({ ok: true, status, name: pg.name || ('#' + pg.guid), guid: pg.guid, detail: pg.cmd === 992 ? `${pg.swings} swing(s)` : `cmd ${pg.cmd}` });
  };

  const failGatherPending = (detail, pg = autoGather.pending) => {
    if (!pg) return;
    autoGather.pending = null;
    autoGather.failed += 1;
    autoGather.nextAt = Date.now() + 250 + (autoGather.paceMs || 0);
    dlog('gather', `${detail} on ${pg.name || pg.guid} (guid ${pg.guid})`);
    pushGatherLog({ ok: false, status: 'failed', name: pg.name || ('#' + pg.guid), guid: pg.guid, detail });
  };

  const bestGatherAction = (category) => {
    const list = autoGather.actions.get(category);
    const usable = (list || []).filter((t) => t.losses - t.wins < 3);
    usable.sort((a, b) => (b.wins - b.losses) - (a.wins - a.losses) || b.at - a.at);
    if (category === 'plant') {
      // HarvestPlantReq is synthesizable and has no checkValue, so it is the
      // default. Only switch to a 992 variant once it has actually succeeded.
      const win992 = usable.find((t) => t.cmd === 992 && t.wins > 0);
      const learned3601 = usable.find((t) => t.cmd === 3601);
      if (win992 && (!learned3601 || win992.wins >= learned3601.wins)) return win992;
      return learned3601 || { cmd: 3601, synthesized: true, key: 'plant:3601' };
    }
    const tpl = usable.find((t) => t.cmd === 992 && t.sig) || null;
    return tpl;
  };

  const gatherNodeEligible = (node, now) => {
    if (node.x === null || node.z === null) return false;
    if (now - (gatherAttempted.get(node.guid) || 0) < GATHER_RETRY_MS) return false;
    if (node.category === 'plant' && node.flower && node.flower.harvested === true) return false;
    return true;
  };

  const pickGatherNode = (categories, now) => {
    const range = Number(autoGather.rangeM) || 0;
    let best = null;
    let bestD = Infinity;
    for (const node of gatherNodes.values()) {
      if (!categories.includes(node.category)) continue;
      if (!gatherNodeEligible(node, now)) continue;
      const d = distanceToNode(node);
      if (d === Infinity) continue;
      if (range > 0 && d > range) continue;
      if (d < bestD) { best = node; bestD = d; }
    }
    return best;
  };

  const actionKeyForBody = (category, bodyHex) => {
    try {
      const root = parseDeep(Buffer.from(bodyHex, 'hex'));
      const slot = numOf(pfield(root, 2));
      const tag = numOf(pfield(root, 3));
      const check = varintBigOf(pfield(root, 5));
      if (slot === null || tag === null || check === null) return null;
      const key = `${category}:992|${slot}|${tag}|${check}`;
      const list = autoGather.actions.get(category) || [];
      return list.some((t) => t.key === key) ? key : null;
    } catch { return null; }
  };

  const sendGatherRequest = (node, cmd, swingPend = null) => {
    if (typeof onInject !== 'function') { autoGather.lastError = 'no injector'; return false; }
    let body = null;
    let templateKey = null;
    if (cmd === 992) {
      const act = bestGatherAction(node.category);
      const verbatimHex = autoGather.verbatim.get(node.guid);
      let source = null;
      if (verbatimHex) {
        source = { bodyHex: verbatimHex, key: null };
        templateKey = actionKeyForBody(node.category, verbatimHex);
      } else if (act) { source = act; templateKey = act.key; }
      if (!source) { setGatherLearnError(node.category); return false; }
      body = substituteVarintField(source.bodyHex, 1, BigInt(node.guid));
      if (playerGuid !== null) body = substituteVarintField(body.toString('hex'), 4, playerGuid);
    } else if (cmd === 943) {
      body = pbVarint(1, BigInt(node.guid));
    } else if (cmd === 3601) {
      if (semantic.sceneId === null) return false;
      body = Buffer.concat([pbVarint(1, BigInt(node.guid)), pbVarint(2, BigInt(semantic.sceneId))]);
      const act = bestGatherAction('plant');
      templateKey = act && act.key ? act.key : 'plant:3601';
    } else {
      return false;
    }
    const r = injectCommand(cmd, body);
    if (!r) return false;
    autoGather.attempts += 1;
    autoGather.lastCategory = node.category;
    gatherAttempted.set(node.guid, Date.now());
    if (swingPend) {
      swingPend.swings += 1;
      swingPend.at = Date.now();
      swingPend.acked = false;
      swingPend.nextSwingAt = 0;
      autoGather.pending = swingPend;
    } else {
      autoGather.pending = {
        cmd, guid: node.guid, category: node.category, name: node.name,
        configId: node.configId, rpcId: r.rpcId, at: Date.now(),
        swings: cmd === 992 ? 1 : 0, acked: false, nextSwingAt: 0, templateKey,
      };
      dlog('gather', `${cmd === 943 ? 'pick up' : cmd === 3601 ? 'harvest' : 'interact with'} ${node.name || node.guid} (${node.category}, guid ${node.guid})`);
    }
    autoGather.nextAt = Date.now() + (cmd === 992 ? Math.max(120, autoGather.swingMs || 280) : 180) + (autoGather.paceMs || 0);
    return true;
  };

  const autoGatherTick = () => {
    if (!autoGather.enabled) { ddecision('autoGather', 'disabled'); return; }
    const now = Date.now();
    if (autoRefresh.phase !== 'idle') { ddecision('autoGather', 'refresh phase', autoRefresh.phase); return; }
    if (sceneLoadBusy(now)) { ddecision('autoGather', 'scene loading'); return; }
    const pg = autoGather.pending;
    if (pg) {
      if (pg.cmd === 992) {
        if (pg.acked) {
          if (pg.swings >= 80) { finishGatherPending(pg.category === 'plant' ? 'harvested' : 'chopped'); return; }
          if (now >= (pg.nextSwingAt || 0)) {
            const node = gatherNodes.get(pg.guid);
            if (node) sendGatherRequest(node, 992, pg);
            else finishGatherPending(pg.category === 'plant' ? 'harvested' : 'chopped');
          }
          return;
        }
        if (now - pg.at > 1400) failGatherPending('no interaction response', pg);
        return;
      }
      if (now - pg.at > 1000) failGatherPending('no response', pg);
      return;
    }
    if (now < autoGather.nextAt) return;

    // Fair priority: drops first (they expire), then flowers, trees, ores.
    // A category with no learned action falls through instead of stalling.
    const order = [];
    if (autoGather.drops) order.push(['drop']);
    if (autoGather.shells) order.push(['shell']);
    if (autoGather.plants) order.push(['plant']);
    if (autoGather.trees) order.push(['tree']);
    if (autoGather.minerals) order.push(['mineral']);
    if (autoGather.chests) order.push(['chest']);
    for (const cats of order) {
      const node = pickGatherNode(cats, now);
      if (!node) continue;
      const cmd = node.category === 'drop' || node.category === 'shell' ? 943
        : node.category === 'plant' ? (bestGatherAction('plant')?.cmd || 3601)
          : 992;
      if (sendGatherRequest(node, cmd)) {
        ddecision('autoGather', 'sent', `${node.category} ${node.name || node.guid}`);
        return;
      }
    }
    ddecision('autoGather', 'no eligible node');
  };

  const buildWaterBody = (guids) => {
    const packed = [];
    for (const g of guids) writeVarint(packed, BigInt(g));
    const param = Buffer.concat([
      pbBytes(1, Buffer.from(packed)),
      pbBytes(2, Buffer.from([0])),
    ]);
    return Buffer.concat([
      pbVarint(1, BigInt(autoWater.itemGuid)),
      pbVarint(2, autoWater.itemNum || 1),
      pbVarint(3, autoWater.itemF3 ?? 2),
      pbBytes(101, param),
    ]);
  };

  const pickWaterTargets = (now) => {
    const range = Math.max(1, Number(autoWater.rangeM) || 8);
    const batch = Math.max(1, Math.min(30, Number(autoWater.batch) || 10));
    const out = [];
    for (const n of gatherNodes.values()) {
      if (n.category !== 'plant' || !n.flower) continue;
      if (n.flower.watered !== false) continue;
      if (n.x === null || n.z === null) continue;
      const last = autoWater.wateredGuids.get(n.guid) || 0;
      if (now - last < 5000) continue;
      const d = distanceToNode(n);
      if (d === Infinity || d > range) continue;
      out.push({ node: n, d });
    }
    out.sort((a, b) => a.d - b.d);
    return out.slice(0, batch).map((x) => x.node);
  };

  const autoWaterTick = () => {
    if (!autoWater.enabled) { ddecision('autoWater', 'disabled'); return; }
    const now = Date.now();
    if (autoRefresh.phase !== 'idle') { ddecision('autoWater', 'refresh phase', autoRefresh.phase); return; }
    if (sceneLoadBusy(now)) { ddecision('autoWater', 'scene loading'); return; }
    if (semantic.sceneId === null) return;
    if (!autoWater.itemGuid || !autoWater.templateHex) {
      if (autoWater.lastError !== 'no watering learned - use Learn > Water flowers') {
        autoWater.lastError = 'no watering learned - use Learn > Water flowers';
        pushEvent('gather', autoWater.lastError);
      }
      ddecision('autoWater', 'no template');
      return;
    }
    if (autoWater.pending) {
      if (now - autoWater.pending.at > 1600) {
        autoWater.failed += 1;
        autoWater.pending = null;
        autoWater.nextAt = now + 600;
        autoWater.lastError = 'no watering response';
      }
      return;
    }
    if (now < autoWater.nextAt) { ddecision('autoWater', 'cooldown', `${autoWater.nextAt - now}ms`); return; }
    const targets = pickWaterTargets(now);
    if (!targets.length) { ddecision('autoWater', 'no unwatered flowers in range'); return; }
    if (typeof onInject !== 'function') { autoWater.lastError = 'no injector'; return; }
    const body = buildWaterBody(targets.map((n) => n.guid));
    const r = injectCommand(1619, body);
    if (!r) return;
    autoWater.attempts += 1;
    autoWater.pending = { guids: targets.map((n) => n.guid), at: now, rpcId: r.rpcId };
    autoWater.nextAt = now + Math.max(120, autoWater.intervalMs || 350);
    autoWater.lastError = null;
    dlog('water', `watering ${targets.length} flower(s) rpc=${r.rpcId}`, { guids: targets.map((n) => n.guid) });
    ddecision('autoWater', 'sent', `${targets.length} target(s)`);
  };


  const saveState = () => {
    if (!STATE_FILE) return;
    stateDirty = false;
    lastStateSave = Date.now();
    try {
      const data = {
        at: lastStateSave,
        playerUid, playerName,
        playerGuid: playerGuid !== null ? playerGuid.toString() : null,
        playerPos,
        sceneId: semantic.sceneId,
        sceneEntities,
        creatures: [...creatures.values()],
        attackTemplate: attackTemplate ? attackTemplate.map((e) => ({ f: e.f, raw: e.raw.toString('hex') })) : null,
        attackTemplateAt,
        eatCmd,
        eatTemplate: eatTemplate ? eatTemplate.toString('hex') : null,
        autoEatFood: autoEat.food,
        bagItems: [...itemBag.values()].filter((it) => it && it.count > 0).map((it) => ({
          guid: it.guid, configId: it.configId, count: it.count, at: it.at,
          ...(it.bagType !== undefined ? { bagType: it.bagType } : {}),
          ...(it.managerType !== undefined ? { managerType: it.managerType } : {}),
        })),
        quickFoodSlots: [...quickFoodSlots].map(([idx, slot]) => [idx, slot.guid, slot.at]),
        autoCaptureEnabled: autoCapture.enabled,
        autoCaptureIntervalMs: autoCapture.intervalMs,
        autoCaptureSkipPrismatic: autoCapture.skipPrismatic !== false,
        autoCaptureUnknownPrismaticPolicy: autoCapture.unknownPrismaticPolicy || 'catch',
        autoCaptureSkipSpecialShadow: autoCapture.skipSpecialShadow === true,
        autoEatEnabled: autoEat.enabled,
        autoEatThresholdPct: autoEat.thresholdPct,
        autoCookEnabled: autoCook.enabled,
        autoCookIntervalMs: autoCook.intervalMs,
        autoCook: {
          cmd: autoCook.cmd,
          responseCmd: autoCook.responseCmd,
          mode: autoCook.mode,
          wireStyle: autoCook.wireStyle,
          recipeId: autoCook.recipeId,
          stoveGuid: autoCook.stoveGuid,
          sceneId: autoCook.sceneId,
          stovePos: autoCook.stovePos,
          isFreeMode: autoCook.isFreeMode,
          hadFreeModeField: autoCook.hadFreeModeField,
          groups: autoCook.groups,
          ingredients: autoCook.ingredients,
          outputConfigId: autoCook.outputConfigId,
          outputCount: autoCook.outputCount,
          templateHex: autoCook.templateHex,
          learnedAt: autoCook.learnedAt,
          learnedFrom: autoCook.learnedFrom,
          reserve: autoCook.reserve,
          recipes: [...(autoCook.recipes || new Map()).values()].map((r) => ({
            recipeId: r.recipeId, cmd: r.cmd, mode: r.mode, wireStyle: r.wireStyle,
            stoveGuid: r.stoveGuid, sceneId: r.sceneId, stovePos: r.stovePos,
            isFreeMode: r.isFreeMode, hadFreeModeField: r.hadFreeModeField,
            groups: r.groups, outputConfigId: r.outputConfigId, outputCount: r.outputCount,
            templateHex: r.templateHex, learnedAt: r.learnedAt, lastAt: r.lastAt,
          })),
        },
        // Store the single resolved reload owner; rapidSyncEnabled is kept for
        // older readers and always agrees with reloadMode.
        reloadMode: reloadMode(),
        autoRefreshEnabled: autoRefresh.enabled,
        autoRefreshMode: autoRefresh.mode,
        autoRefreshDelayMs: autoRefresh.delayMs,
        rapidSyncEnabled: rapidSync.enabled,
        rapidSyncIntervalMs: rapidSync.intervalMs,
        debugEnabled: debugInfo.enabled,
        debugTracePackets: debugInfo.tracePackets,
        lastCreatureSceneId,
        auxSceneId,
        refreshBodies: [...refreshBodies].map(([id, body]) => [id, body.toString('hex')]),
        fastTravel: [...fastTravel.points.values()].map((p) => ({
          pointId: p.pointId, pointGuid: p.pointGuid, label: p.label,
          sceneId: p.sceneId, count: p.count, lastAt: p.lastAt, bodyHex: p.bodyHex,
        })),
        autoGather: {
          enabled: autoGather.enabled,
          drops: autoGather.drops,
          shells: autoGather.shells,
          trees: autoGather.trees,
          plants: autoGather.plants,
          minerals: autoGather.minerals,
          chests: autoGather.chests,
          rangeM: autoGather.rangeM,
          swingMs: autoGather.swingMs,
          paceMs: autoGather.paceMs,
          picked: autoGather.picked,
          chopped: autoGather.chopped,
          harvested: autoGather.harvested,
          failed: autoGather.failed,
          attempts: autoGather.attempts,
          actions: [...autoGather.actions.entries()].map(([category, list]) => ({
            category,
            list: list.map((t) => ({
              key: t.key, cmd: t.cmd, sig: t.sig, bodyHex: t.bodyHex,
              targetGuid: t.targetGuid, at: t.at, wins: t.wins, losses: t.losses,
            })),
          })),
          verbatim: [...autoGather.verbatim.entries()],
        },
        autoWater: {
          enabled: autoWater.enabled,
          rangeM: autoWater.rangeM,
          batch: autoWater.batch,
          intervalMs: autoWater.intervalMs,
          itemGuid: autoWater.itemGuid,
          itemNum: autoWater.itemNum,
          itemF3: autoWater.itemF3,
          templateHex: autoWater.templateHex,
          learnedAt: autoWater.learnedAt,
          watered: autoWater.watered,
          failed: autoWater.failed,
        },
        autoCaptureGovernor: {
          governorMs: autoCapture.governorMs,
          depth: autoCapture.depth,
        },
        headState: { ...headState },
      };
      const serialized = JSON.stringify(data);
      const tmpFile = STATE_FILE + '.tmp';
      fs.writeFileSync(tmpFile, serialized);
      try {
        if (fs.existsSync(STATE_FILE)) fs.copyFileSync(STATE_FILE, STATE_FILE + '.bak');
      } catch { /* backup is best-effort */ }
      fs.renameSync(tmpFile, STATE_FILE);
    } catch { /* cache is best-effort */ }
  };
  const flush = () => {
    if (!STATE_FILE) return false;
    try { saveState(); return true; } catch { return false; }
  };

  const loadState = () => {
    let savedData = null;
    let starterData = null;
    if (STATE_FILE) {
      for (const file of [STATE_FILE, STATE_FILE + '.bak']) {
        try {
          const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
          // Ignore a stale live cache, but fall back to the clean starter profile.
          if (saved && typeof saved === 'object' && !(saved.at && Date.now() - saved.at > 12 * 60 * 60 * 1000)) { savedData = saved; break; }
        } catch { /* try next candidate */ }
      }
    }
    const starterFile = options.starterFile === undefined ? path.join(HEREDIR, '..', 'starter-profile.json') : options.starterFile;
    if (starterFile) {
      try {
        const starter = JSON.parse(fs.readFileSync(starterFile, 'utf8'));
        if (starter && typeof starter === 'object') starterData = starter;
      } catch { /* no starter profile */ }
    }
    let data = savedData || starterData;
    if (!data) {
      // Nothing saved and no starter profile: automation stays OFF. Users opt in
      // explicitly via the master switch (`auto on` / web checkbox) or `defaults`.
      applyReloadMode('off');
      autoRefresh.delayMs = DEFAULT_LOOP.refreshDelayMs;
      return;
    }
    if (starterData && savedData) {
      // Fill gaps a fresh/partial profile may have with the generic protocol
      // seeds (no personal data is ever copied from another account).
      if (!Array.isArray(data.attackTemplate) || !data.attackTemplate.length) data.attackTemplate = starterData.attackTemplate;
      if (!Array.isArray(data.fastTravel) || !data.fastTravel.length) data.fastTravel = starterData.fastTravel;
      if (data.eatCmd === undefined || data.eatCmd === null) data.eatCmd = starterData.eatCmd;
      if (!data.eatTemplate) data.eatTemplate = starterData.eatTemplate;
    }
    try {
      if (typeof data.playerUid === 'number') { playerUid = data.playerUid; counters.playerUid = data.playerUid; }
      if (typeof data.playerName === 'string') { playerName = data.playerName; counters.playerName = data.playerName; }
      if (typeof data.playerGuid === 'string' && /^\d+$/.test(data.playerGuid)) playerGuid = BigInt(data.playerGuid);
      // Live session state (scene / player position / entity count) is NOT
      // restored: showing a cached scene made the panel look connected while no
      // game session was live. The next 5001 of a live login fills them again.
      // Learned data below (templates, refresh bodies, bag, recipes) still loads.
      // Saved creatures are intentionally NOT restored: entity guids from a
      // previous connection session no longer exist on the server (ghost
      // targets that time out forever). The fresh 5001/5018 on reconnect
      // repopulates the live creature set. attackTemplate / eatTemplate /
      // cook knowledge / bag items are stable and safe to restore.
      if (Array.isArray(data.attackTemplate) && data.attackTemplate.length) {
        const restored = data.attackTemplate
          .filter((e) => e && Number.isFinite(e.f) && typeof e.raw === 'string')
          .map((e) => ({ f: e.f, raw: Buffer.from(e.raw, 'hex') }));
        if (isValidCaptureTemplate(restored)) {
          attackTemplate = restored;
          attackTemplateAt = Number(data.attackTemplateAt) || Date.now();
          attackTemplateSeeded = false;
        } else {
          // Keep the generic seed so auto capture still works; a real in-game
          // capture will replace it.
          attackTemplate = seedCaptureTemplate();
          attackTemplateAt = 0;
          attackTemplateSeeded = true;
          log('[decoder] ignored invalid saved attack template; using the generic one');
        }
      }
      if (Number.isInteger(data.eatCmd)) eatCmd = data.eatCmd;
      if (typeof data.eatTemplate === 'string' && data.eatTemplate.length >= 2) eatTemplate = Buffer.from(data.eatTemplate, 'hex');
      if (data.autoEatFood && typeof data.autoEatFood === 'object') autoEat.food = data.autoEatFood;
      if (Array.isArray(data.bagItems)) {
        for (const it of data.bagItems) {
          if (!it || typeof it.guid !== 'string' || !Number.isFinite(Number(it.configId))) continue;
          const count = Number(it.count) || 0;
          if (count > 0) {
            itemBag.set(it.guid, {
              guid: it.guid,
              configId: Number(it.configId),
              count,
              at: Number(it.at) || 0,
              ...(Number.isFinite(Number(it.bagType)) ? { bagType: Number(it.bagType) } : {}),
              ...(Number.isFinite(Number(it.managerType)) ? { managerType: Number(it.managerType) } : {}),
            });
          }
        }
      }
      if (Array.isArray(data.quickFoodSlots)) {
        for (const slot of data.quickFoodSlots) {
          if (!Array.isArray(slot) || slot.length < 2) continue;
          const idx = Number(slot[0]);
          const guid = String(slot[1] || '');
          if (Number.isFinite(idx) && /^\d+$/.test(guid)) {
            quickFoodSlots.set(idx, { guid, at: Number(slot[2]) || 0 });
          }
        }
      }
      if (data.autoCaptureEnabled === true) autoCapture.enabled = true;
    if (typeof data.autoCaptureSkipPrismatic === 'boolean') autoCapture.skipPrismatic = data.autoCaptureSkipPrismatic;
    if (data.autoCaptureUnknownPrismaticPolicy === 'catch' || data.autoCaptureUnknownPrismaticPolicy === 'skip') autoCapture.unknownPrismaticPolicy = data.autoCaptureUnknownPrismaticPolicy;
    if (typeof data.autoCaptureSkipSpecialShadow === 'boolean') autoCapture.skipSpecialShadow = data.autoCaptureSkipSpecialShadow;
      if (Number.isFinite(data.autoCaptureIntervalMs)) {
        const loadedInterval = Math.round(data.autoCaptureIntervalMs);
        // Migrate old default floors to the unlimited adaptive start gap.
        // This is the user's start gap, so use it immediately instead of
        // restoring a potentially large adaptive backoff from the previous
        // session.
        autoCapture.intervalMs = Math.max(CAPTURE_MIN_GAP_MS,
          Math.min(autoCapture.maxGapMs, loadedInterval));
        autoCapture.governorMs = autoCapture.intervalMs;
        autoCapture.governorFloorMs = CAPTURE_MIN_GAP_MS;
      }
      if (data.autoEatEnabled === true) autoEat.enabled = true;
      if (data.autoCookEnabled === true) autoCook.enabled = true;
      if (Number.isFinite(Number(data.autoCookIntervalMs))) {
        autoCook.intervalMs = Math.max(200, Math.min(15000, Math.round(Number(data.autoCookIntervalMs))));
      }
      if (data.autoCook && typeof data.autoCook === 'object') {
        const c = data.autoCook;
        if (Number.isInteger(c.cmd) && c.cmd > 0 && c.cmd <= 65535) autoCook.cmd = c.cmd;
        if (Number.isInteger(c.responseCmd) && c.responseCmd > 0 && c.responseCmd <= 65535) autoCook.responseCmd = c.responseCmd;
        if (Number.isInteger(c.recipeId) && c.recipeId > 0) autoCook.recipeId = c.recipeId;
        if (typeof c.stoveGuid === 'string' && /^\d+$/.test(c.stoveGuid) && /^[1-9]/.test(c.stoveGuid)) autoCook.stoveGuid = c.stoveGuid;
        if (Number.isInteger(c.sceneId) && c.sceneId > 0) autoCook.sceneId = c.sceneId;
        if (c.stovePos && typeof c.stovePos === 'object'
            && Number.isFinite(Number(c.stovePos.x)) && Number.isFinite(Number(c.stovePos.z))) {
          autoCook.stovePos = { x: Number(c.stovePos.x), y: Number(c.stovePos.y) || 0, z: Number(c.stovePos.z) };
        }
        autoCook.isFreeMode = c.isFreeMode === true;
        autoCook.hadFreeModeField = c.hadFreeModeField === true;
        autoCook.mode = c.mode === 'single' ? 'single' : 'batch';
        autoCook.wireStyle = c.wireStyle === 'direct' ? 'direct' : (autoCook.mode === 'single' ? 'flat' : 'grouped');
        if (Number.isInteger(c.outputConfigId) && c.outputConfigId > 0) autoCook.outputConfigId = c.outputConfigId;
        if (Number.isFinite(Number(c.outputCount))) autoCook.outputCount = Math.max(0, Math.floor(Number(c.outputCount)));
        if (typeof c.templateHex === 'string' && /^[0-9a-f]+$/i.test(c.templateHex)) autoCook.templateHex = c.templateHex;
        if (Number.isFinite(Number(c.learnedAt))) autoCook.learnedAt = Number(c.learnedAt) || 0;
        if (typeof c.learnedFrom === 'string') autoCook.learnedFrom = c.learnedFrom;
        const cleanIng = (ing) => {
          if (!ing || typeof ing.guid !== 'string' || !/^\d+$/.test(ing.guid)) return null;
          const count = Math.floor(Number(ing.count));
          if (!Number.isFinite(count) || count <= 0) return null;
          const cfg = ing.configId === null || ing.configId === undefined ? null : Number(ing.configId);
          return { guid: ing.guid, count, configId: Number.isFinite(cfg) ? cfg : null };
        };
        if (Array.isArray(c.groups) && c.groups.length) {
          autoCook.groups = [];
          for (const g of c.groups) {
            if (!Array.isArray(g)) continue;
            const clean = g.map(cleanIng).filter(Boolean);
            if (clean.length) autoCook.groups.push(clean);
          }
          autoCook.ingredients = autoCook.groups.flat();
        } else if (Array.isArray(c.ingredients)) {
          autoCook.ingredients = c.ingredients.map(cleanIng).filter(Boolean);
          if (!c.mode && autoCook.ingredients.length) autoCook.mode = 'single';
          autoCook.groups = autoCook.ingredients.length ? [autoCook.ingredients] : [];
        } else {
          autoCook.ingredients = [];
          autoCook.groups = [];
        }
        if (Number.isFinite(Number(c.reserve))) {
          autoCook.reserve = Math.max(0, Math.min(50, Math.round(Number(c.reserve))));
        }
        // Restore every learned recipe so multi-dish auto cook survives a restart.
        if (Array.isArray(c.recipes)) {
          const cleanGroups = (raw) => {
            const out = [];
            for (const g of Array.isArray(raw) ? raw : []) {
              if (!Array.isArray(g)) continue;
              const clean = g.map(cleanIng).filter(Boolean);
              if (clean.length) out.push(clean);
            }
            return out;
          };
          for (const rec of c.recipes) {
            if (!rec || !Number.isInteger(rec.recipeId) || rec.recipeId <= 0) continue;
            if (!Number.isInteger(rec.cmd) || rec.cmd <= 0) continue;
            if (typeof rec.stoveGuid !== 'string' || !/^[1-9]\d*$/.test(rec.stoveGuid)) continue;
            const rGroups = cleanGroups(rec.groups);
            if (!rGroups.length) continue;
            autoCook.recipes.set(rec.recipeId, {
              recipeId: rec.recipeId, cmd: rec.cmd,
              mode: rec.mode === 'single' ? 'single' : 'batch',
              wireStyle: rec.wireStyle === 'direct' ? 'direct' : (rec.mode === 'single' ? 'flat' : 'grouped'),
              stoveGuid: rec.stoveGuid,
              sceneId: Number.isInteger(rec.sceneId) ? rec.sceneId : null,
              stovePos: rec.stovePos && typeof rec.stovePos === 'object' ? rec.stovePos : null,
              isFreeMode: rec.isFreeMode === true, hadFreeModeField: rec.hadFreeModeField === true,
              groups: rGroups, ingredients: rGroups.flat(),
              outputConfigId: Number.isInteger(rec.outputConfigId) && rec.outputConfigId > 0 ? rec.outputConfigId : null,
              outputCount: Math.max(0, Math.floor(Number(rec.outputCount) || 0)),
              templateHex: typeof rec.templateHex === 'string' ? rec.templateHex : null,
              learnedAt: Number(rec.learnedAt) || 0, lastAt: Number(rec.lastAt) || 0,
            });
          }
          // The active recipe must exist in the restored set.
          if (autoCook.recipeId !== null && !autoCook.recipes.has(autoCook.recipeId)) {
            autoCook.recipeId = null;
            autoCook.cmd = null;
            autoCook.groups = [];
            autoCook.ingredients = [];
          }
        }
        if (autoCook.cmd === null || autoCook.recipeId === null
            || autoCook.stoveGuid === null || !autoCook.ingredients.length) {
          if (!autoCook.recipes.size) {
            autoCook.cmd = null;
            autoCook.recipeId = null;
            autoCook.stoveGuid = null;
            autoCook.ingredients = [];
            autoCook.groups = [];
            autoCook.outputConfigId = null;
            autoCook.outputCount = 0;
          }
        }
      }
      if (Number.isFinite(Number(data.autoEatThresholdPct))) {
        autoEat.thresholdPct = Math.max(1, Math.min(90, Math.round(Number(data.autoEatThresholdPct))));
      }
      // Cooked meal config is authoritative for auto-eat too.
      if (autoCook.outputConfigId !== null && autoCook.outputConfigId !== undefined) {
        if (!autoEat.food || Number(autoEat.food.configId) !== Number(autoCook.outputConfigId)) {
          autoEat.food = { ...(autoEat.food || {}), guid: null, configId: Number(autoCook.outputConfigId) };
        }
      }
      if (data.autoRefreshMode === 'resync' || data.autoRefreshMode === 'switch') {
        // Default to no-loading-screen same-scene resync on startup; the
        // 10030 round-trip switch mode is still selectable in the UI for the
        // current session, but a stale persisted "switch" must not cause
        // loading screens after a restart.
        autoRefresh.mode = 'resync';
      }
      if (Number.isFinite(Number(data.autoRefreshDelayMs))) {
        autoRefresh.delayMs = Math.max(500, Math.min(15000, Math.round(Number(data.autoRefreshDelayMs))));
      }
      if (Number.isFinite(Number(data.rapidSyncIntervalMs))) {
        rapidSync.intervalMs = Math.max(0, Math.round(Number(data.rapidSyncIntervalMs)));
      }
      // Resolve the ONE reload owner from whatever the saved state says. An
      // older profile may set both; rapid wins because it is the fast path.
      // Auto capture also implies a reload owner, otherwise it can never find
      // creatures after clearing a scene.
      {
        // Resolve ONE reload owner from the saved switches.
        // Auto capture needs a reload owner, and rapid (same-scene resync) is
        // the fast path the standard loop uses, so when capture is on and any
        // reload was configured, rapid wins over the slower refresh mode. Only
        // an explicit refresh-without-capture profile keeps refresh.
        let mode = 'off';
        const wantsReload = data.rapidSyncEnabled === true || data.autoRefreshEnabled === true;
        if (autoCapture.enabled || wantsReload) {
          mode = (data.autoRefreshEnabled === true && data.rapidSyncEnabled !== true && !autoCapture.enabled)
            ? 'refresh' : 'rapid';
        }
        applyReloadMode(mode);
      }
      if (data.debugEnabled === true) debugInfo.enabled = true;
      if (data.debugTracePackets === true) debugInfo.tracePackets = true;
      if (Array.isArray(data.refreshBodies)) {
        for (const entry of data.refreshBodies) {
          if (!Array.isArray(entry) || entry.length < 2) continue;
          const sceneId = Number(entry[0]);
          const hex = String(entry[1] || '');
          if (Number.isFinite(sceneId) && /^[0-9a-f]+$/i.test(hex)) {
            refreshBodies.set(sceneId, Buffer.from(hex, 'hex'));
          }
        }
      }
      if (Array.isArray(data.fastTravel)) {
        for (const p of data.fastTravel) {
          if (!p || !Number.isFinite(Number(p.pointId)) || typeof p.bodyHex !== 'string') continue;
          if (!/^[0-9a-f]+$/i.test(p.bodyHex)) continue;
          const key = Number(p.pointId);
          const rec = fastTravel.points.get(key) || {
            pointId: key, pointGuid: null, label: '', sceneId: null, count: 0, lastAt: 0,
            bodyHex: p.bodyHex,
          };
          if (p.pointGuid !== undefined && p.pointGuid !== null) rec.pointGuid = String(p.pointGuid);
          if (typeof p.label === 'string') rec.label = p.label.slice(0, 40);
          if (p.sceneId !== null && p.sceneId !== undefined && Number.isFinite(Number(p.sceneId))) rec.sceneId = Number(p.sceneId);
          rec.count = Math.max(rec.count, Number(p.count) || 0);
          rec.lastAt = Math.max(rec.lastAt, Number(p.lastAt) || 0);
          rec.bodyHex = p.bodyHex;
          fastTravel.points.set(key, rec);
        }
      }
      if (data.autoGather && typeof data.autoGather === 'object') {
        const g = data.autoGather;
        if (typeof g.enabled === 'boolean') autoGather.enabled = g.enabled;
        for (const k of ['drops', 'shells', 'trees', 'plants', 'minerals', 'chests']) {
          if (typeof g[k] === 'boolean') autoGather[k] = g[k];
        }
        if (Number.isFinite(Number(g.rangeM))) autoGather.rangeM = Math.max(0, Math.min(500, Number(g.rangeM)));
        if (Number.isFinite(Number(g.swingMs))) autoGather.swingMs = Math.max(120, Math.min(2000, Number(g.swingMs)));
        if (Number.isFinite(Number(g.paceMs))) autoGather.paceMs = Math.max(0, Math.min(1500, Number(g.paceMs)));
        for (const k of ['picked', 'chopped', 'harvested', 'failed', 'attempts']) {
          if (Number.isFinite(Number(g[k]))) autoGather[k] = Number(g[k]);
        }
        const addAction = (category, t) => {
          if (!category || !Number.isFinite(Number(t.cmd)) || typeof t.bodyHex !== 'string') return;
          if (!/^[0-9a-f]+$/i.test(t.bodyHex)) return;
          const cmd = Number(t.cmd);
          let sig = t.sig && typeof t.sig === 'object' ? {
            slot: Number(t.sig.slot), tag: Number(t.sig.tag), check: String(t.sig.check),
          } : null;
          if (cmd === 992 && !sig) {
            const parsed = parseDeep(Buffer.from(t.bodyHex, 'hex'));
            const slot = numOf(pfield(parsed, 2));
            const tag = numOf(pfield(parsed, 3));
            const check = varintBigOf(pfield(parsed, 5));
            if (slot === null || tag === null || check === null) return;
            sig = { slot, tag, check: check.toString() };
          }
          const key = category + ':' + (cmd === 992 ? `992|${sig.slot}|${sig.tag}|${sig.check}` : String(cmd));
          const list = autoGather.actions.get(category) || [];
          if (!list.some((x) => x.key === key)) {
            list.push({
              key, cmd, category, sig, bodyHex: t.bodyHex,
              targetGuid: t.targetGuid != null ? String(t.targetGuid) : null,
              at: Number(t.at) || 0, wins: Number(t.wins) || 0, losses: Number(t.losses) || 0,
            });
            autoGather.actions.set(category, list);
          }
        };
        if (Array.isArray(g.actions)) {
          for (const grp of g.actions) {
            if (!grp || !Array.isArray(grp.list)) continue;
            for (const t of grp.list) addAction(grp.category, t);
          }
        }
        if (Array.isArray(g.templates)) { // migration from v2 state
          // v2 only actually replayed 992 for trees/ores/chests. Its "plant"
          // and "drop" 992 templates were accidental (often watering-can
          // interactions), so do not promote them to harvest actions.
          for (const t of g.templates) {
            if (!t) continue;
            const category = t.category || 'unknown';
            if (category === 'plant' || category === 'drop' || category === 'shell') continue;
            addAction(category, t);
          }
        }
        if (Array.isArray(g.verbatim)) {
          for (const [guid, hex] of g.verbatim) {
            if (guid != null && typeof hex === 'string' && /^[0-9a-f]+$/i.test(hex)) {
              autoGather.verbatim.set(String(guid), hex);
            }
          }
        }
      }
      if (data.autoWater && typeof data.autoWater === 'object') {
        const w = data.autoWater;
        if (typeof w.enabled === 'boolean') autoWater.enabled = w.enabled;
        if (Number.isFinite(Number(w.rangeM))) autoWater.rangeM = Math.max(1, Math.min(60, Number(w.rangeM)));
        if (Number.isFinite(Number(w.batch))) autoWater.batch = Math.max(1, Math.min(30, Number(w.batch)));
        if (Number.isFinite(Number(w.intervalMs))) autoWater.intervalMs = Math.max(120, Math.min(5000, Number(w.intervalMs)));
        if (typeof w.itemGuid === 'string' && /^\d+$/.test(w.itemGuid)) autoWater.itemGuid = w.itemGuid;
        if (Number.isFinite(Number(w.itemNum))) autoWater.itemNum = Number(w.itemNum);
        if (Number.isFinite(Number(w.itemF3))) autoWater.itemF3 = Number(w.itemF3);
        if (autoWater.itemF3 === undefined) autoWater.itemF3 = 2;
        if (typeof w.templateHex === 'string' && /^[0-9a-f]+$/i.test(w.templateHex)) autoWater.templateHex = w.templateHex;
        if (Number.isFinite(Number(w.learnedAt))) autoWater.learnedAt = Number(w.learnedAt);
        if (Number.isFinite(Number(w.watered))) autoWater.watered = Number(w.watered);
        if (Number.isFinite(Number(w.failed))) autoWater.failed = Number(w.failed);
      }
      if (data.autoCaptureGovernor && typeof data.autoCaptureGovernor === 'object') {
        const gv = data.autoCaptureGovernor;
        // governorMs is adaptive runtime state, not a user setting. Restoring
        // it made every restart begin at the previous session's worst backoff.
        // Keep the saved pipeline depth, but start the gap from intervalMs.
        if (Number.isFinite(Number(gv.depth))) autoCapture.depth = Math.max(1, Math.min(autoCapture.maxDepth, Math.round(Number(gv.depth))));
        if (autoCapture.governorMs < CAPTURE_MIN_GAP_MS) autoCapture.governorMs = CAPTURE_MIN_GAP_MS;
        if (autoCapture.governorFloorMs < CAPTURE_MIN_GAP_MS) autoCapture.governorFloorMs = CAPTURE_MIN_GAP_MS;
      }
      if (Number.isFinite(data.auxSceneId)) auxSceneId = data.auxSceneId;
      if (Number.isFinite(data.lastCreatureSceneId)) lastCreatureSceneId = data.lastCreatureSceneId;
      else if (Number.isFinite(semantic.sceneId) && (sceneEntities > 500 || creatures.size > 0)) {
        lastCreatureSceneId = semantic.sceneId;
      }
      // Repair corrupted refresh bodies: two scene ids must not share the same
      // cmd 902 enter body. Older builds could pair a stale real 902 body with
      // a hidden resync 5001, which made switch-refresh send the current
      // scene's body (server rejects with 903 retcode 582).
      let repairedCache = false;
      const byBodyHex = new Map();
      for (const [id, body] of [...refreshBodies.entries()]) {
        const hex = body.toString('hex');
        if (!byBodyHex.has(hex)) byBodyHex.set(hex, []);
        byBodyHex.get(hex).push(id);
      }
      for (const ids of byBodyHex.values()) {
        if (ids.length <= 1) continue;
        let keep = ids[0];
        if (semantic.sceneId !== null && ids.includes(Number(semantic.sceneId))) keep = Number(semantic.sceneId);
        else if (lastCreatureSceneId !== null && ids.includes(lastCreatureSceneId)) keep = lastCreatureSceneId;
        else if (ids.includes(10030)) keep = 10030;
        for (const id of ids) if (id !== keep) { refreshBodies.delete(id); repairedCache = true; }
      }
      const targetBody = lastCreatureSceneId !== null ? refreshBodies.get(lastCreatureSceneId) : null;
      const targetHex = targetBody ? targetBody.toString('hex') : null;
      const auxBody = refreshBodies.get(auxSceneId);
      if (auxSceneId === lastCreatureSceneId || !auxBody || (targetHex !== null && auxBody.toString('hex') === targetHex)) {
        const candidate = [...refreshBodies.entries()].find(([id, body]) => id !== lastCreatureSceneId
          && (targetHex === null || body.toString('hex') !== targetHex));
        if (candidate && candidate[0] !== auxSceneId) { auxSceneId = candidate[0]; repairedCache = true; }
      }
      if (repairedCache) {
        stateDirty = true;
        pushEvent('refresh', `repaired scene refresh cache: target=${lastCreatureSceneId} aux=${auxSceneId} scenes=${[...refreshBodies.keys()].join(',')}`);
      }
      if (data.headState && Number.isFinite(data.headState.rpcId)) {
        headState = {
          clientSequenceId: Number(data.headState.clientSequenceId) || 0,
          rpcId: Number(data.headState.rpcId) || 0,
        };
      }
    } catch { /* first run / corrupt cache */ }
  };
  loadState();
  // Safety default: ALL automation starts OFF every launch, even when an older
  // state-cache.json saved enabled=true. Learned data, thresholds, templates and
  // switches are restored, but the user must turn automation on explicitly via
  // the master switch (`auto on` / web checkbox) or `defaults`.
  autoCapture.enabled = false;
  autoCapture.templateStale = false;
  autoCapture.templateRejects = 0;
  autoCapture.lastError = null;
  clearAllCapturePending();
  autoEat.enabled = false;
  autoEat.preparedGuid = null;
  autoEat.pendingGuid = null;
  autoEat.pendingUntil = 0;
  autoCook.enabled = false;
  autoCook.pending = null;
  autoGather.enabled = false;
  autoGather.pending = null;
  autoWater.enabled = false;
  autoWater.pending = null;
  applyReloadMode('off');
  stateDirty = false;
  // Auto scene refresh is only hidden in the dashboard: its saved enabled
  // state and functionality stay intact.
  const seedFile = path.join(HEREDIR, '..', 'bag-seed.json');
  if (itemBag.size === 0) {
    try {
      const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
      const arr = Array.isArray(seed) ? seed : (Array.isArray(seed?.items) ? seed.items : []);
      for (const it of arr) {
        if (!it || typeof it.guid !== 'string' || !Number.isFinite(Number(it.configId))) continue;
        const count = Number(it.count) || 1;
        itemBag.set(it.guid, {
          guid: it.guid,
          configId: Number(it.configId),
          count,
          at: Number(it.at) || Date.now(),
        });
      }
    } catch { /* optional */ }
  }

  const autoBootstrapSceneSync = () => {
    if (semantic.sceneId !== null || sceneLoadSeq > 0 || sceneLoading) return;
    // Only ask for the world snapshot once real packets decode with our key;
    // otherwise we would inject encrypted 5026 into a session we cannot read.
    if (!keyReady) return;
    if (autoBootstrapTries >= 4) return;
    const now = Date.now();
    if (!lastGamePacketAt || now - lastGamePacketAt > 2500) return; // no live traffic yet
    if (now - autoBootstrapAt < 3500) return;
    autoBootstrapAt = now;
    autoBootstrapTries += 1;
    if (typeof onInject !== 'function') return;
    injectCommand(5026, Buffer.alloc(0)); // same-scene 5001 request
    dlog('scene', `auto bootstrap scene sync (try ${autoBootstrapTries})`);
  };

  const autoTimer = setInterval(() => {
    try {
      if (stealthHide && Date.now() - stealthHideAt > 6000) {
        dlog('sync', `stealth watchdog cleared hidden state after ${Date.now() - stealthHideAt}ms`, { phase: autoRefresh.phase, rapid: rapidSync.enabled });
        clearStealth('watchdog timeout');
      }
    } catch { /* ignore */ }
    try { refreshLocalTables(); } catch { /* ignore */ }
    try { autoBootstrapSceneSync(); } catch { /* ignore */ }
    try { autoCaptureTick(); } catch (error) { autoCapture.lastError = error.message; }
    try { autoGatherTick(); } catch (error) { autoGather.lastError = error.message; }
    try { autoWaterTick(); } catch (error) { autoWater.lastError = error.message; }
    try { autoEatTick(); } catch (error) { autoEat.lastError = error.message; }
    try { autoCookTick(); } catch (error) { autoCook.lastError = error.message; }
    try { rapidSyncTick(); } catch (error) { rapidSync.lastError = error.message; }
    try { autoRefreshTick(); } catch (error) { autoRefresh.lastError = error.message; }
    if (stateDirty && Date.now() - lastStateSave > 1500) saveState();
  }, 10);
  autoTimer.unref?.();

  const api = {
    onClientPacket(info) { handle('c2s', info); },
    onServerPacket(info) { handle('s2c', info); },
    snapshot() {
      syncStats();
      Object.assign(counters, semantic);
      semantic.creatures = creatures.size;
      counters.creatures = creatures.size;
      counters.sceneEntities = sceneEntities;
      if (playerUid !== null) counters.playerUid = playerUid;
      if (playerName !== null) counters.playerName = playerName;
      if (playerGuid !== null) counters.playerGuid = playerGuid.toString();
      counters.entities = entities.size;
      counters.staminaPoints = semantic.staminaPoints;
      counters.staminaLimit = semantic.staminaLimit;
      counters.staminaSource = semantic.staminaSource;
      counters.keyReady = keyReady;
      counters.phase2Ready = keyReady;
      counters.keyFailures = keyFailures;
      counters.framesWithKey = framesWithKey;
      counters.activeKey = activeKeyC2S === key ? 1 : (key2 && activeKeyC2S === key2 ? 2 : 0);
      counters.derivedK0 = !!derivedKey;
      const { flows, ...rest } = counters; // relay owns `flows`
      return rest;
    },
    get recentFrames() { return recentFrames; },
    get entities() { return entities; },
    get creatures() { return creatures; },
    get events() { return eventLog; },
    get autoCaptureState() {
      return {
        enabled: autoCapture.enabled,
        intervalMs: autoCapture.intervalMs,
        paceMs: autoCapture.paceMs || 0,
        governorMs: autoCapture.governorMs,
        minGapMs: autoCapture.minGapMs,
        maxGapMs: autoCapture.maxGapMs,
        depth: autoCapture.depth,
        maxDepth: autoCapture.maxDepth,
        inFlight: autoCapture.pendings.size,
        rateLimited: autoCapture.rateLimited,
        captured: autoCapture.captured,
        failed: autoCapture.failed,
        attempts: autoCapture.attempts,
        currentTarget: autoCapture.pending ? autoCapture.currentTarget : null,
        lastError: autoCapture.lastError,
        hasTemplate: !!attackTemplate,
        templateStale: autoCapture.templateStale === true,
        templateRejects: autoCapture.templateRejects || 0,
        templateSeeded: attackTemplateSeeded === true,
        skipPrismatic: autoCapture.skipPrismatic !== false,
        unknownPrismaticPolicy: autoCapture.unknownPrismaticPolicy || 'catch',
        skipSpecialShadow: autoCapture.skipSpecialShadow === true,
      };
    },
    get autoEatState() {
      const foodCfg = autoEat.food && autoEat.food.configId !== undefined && autoEat.food.configId !== null
        ? Number(autoEat.food.configId) : null;
      const foods = foodsInBag();
      let knownFoods = foods.length;
      let preferredFoods = 0;
      if (foodCfg !== null) {
        for (const it of foods) if (Number(it.configId) === foodCfg) preferredFoods += 1;
      }
      return {
        enabled: autoEat.enabled,
        fed: autoEat.fed,
        attempts: autoEat.attempts,
        food: autoEat.food,
        lastError: autoEat.lastError,
        staminaPoints: semantic.staminaPoints,
        staminaLimit: semantic.staminaLimit,
        staminaSource: semantic.staminaSource,
        thresholdPct: autoEat.thresholdPct,
        threshold: autoEat.threshold,
        hasTemplate: eatCmd !== null,
        eatCmd,
        knownFoods,
        preferredFoods,
        // Ready-to-eat = food visible in the bag, or a food equipped in the
        // quickbar that the bag snapshot has not caught up with yet.
        hasQuickFood: (() => {
          const slot0 = quickFoodSlots.get(0);
          return !!(slot0 && slot0.guid);
        })(),
        bagItems: itemBag.size,
        quickFoodSlots: quickFoodSlots.size,
      };
    },
    get autoCookState() {
      const recipes = [...(autoCook.recipes || new Map()).values()];
      const learned = autoCook.recipeId !== null
        && (recipes.length > 0
          || (autoCook.cmd !== null && autoCook.stoveGuid !== null && autoCook.ingredients.length > 0));
      const targetFoodConfigId = autoCook.outputConfigId !== null && autoCook.outputConfigId !== undefined
        ? Number(autoCook.outputConfigId)
        : null;
      return {
        enabled: autoCook.enabled,
        intervalMs: autoCook.intervalMs,
        attempts: autoCook.attempts,
        completed: autoCook.completed,
        failures: autoCook.failures,
        learned,
        mode: autoCook.mode,
        wireStyle: autoCook.wireStyle,
        cmd: autoCook.cmd,
        responseCmd: autoCook.responseCmd,
        recipeId: autoCook.recipeId,
        stoveGuid: autoCook.stoveGuid,
        sceneId: autoCook.sceneId,
        currentSceneId: semantic.sceneId,
        stovePos: autoCook.stovePos,
        stoveDistance: (() => {
          if (!autoCook.stovePos || !playerPos || typeof playerPos.x !== 'number' || typeof playerPos.z !== 'number') return null;
          const dx = playerPos.x - autoCook.stovePos.x;
          const dz = playerPos.z - autoCook.stovePos.z;
          return Math.round(Math.sqrt(dx * dx + dz * dz) * 10) / 10;
        })(),
        isFreeMode: autoCook.isFreeMode,
        groups: autoCook.groups.map((g) => g.map((ing) => ({ ...ing }))),
        portionCount: autoCook.groups.length,
        ingredients: autoCook.ingredients.map((ing) => ({ ...ing })),
        ingredientCount: autoCook.ingredients.length,
        outputConfigId: autoCook.outputConfigId,
        outputCount: autoCook.outputCount,
        targetFoodConfigId,
        bagFoodCount: cookFoodInBag(targetFoodConfigId),
        learnedAt: autoCook.learnedAt,
        learnedFrom: autoCook.learnedFrom,
        pending: !!autoCook.pending,
        pendingMs: autoCook.pending ? Math.max(0, Date.now() - autoCook.pendingAt) : 0,
        lastError: autoCook.lastError,
        lastResultAt: autoCook.lastResultAt,
        lastResponseAt: autoCook.lastResponseAt,
        lastRetcode: autoCook.lastRetcode,
        bagItems: itemBag.size,
        reserve: autoCook.reserve,
        shortOn: autoCook.lastShortOn || null,
        dishes: (autoCook.recipes ? [...autoCook.recipes.values()] : []).map((r) => ({
          recipeId: r.recipeId,
          name: dishNameOfRecipe(r.recipeId) || ('recipe ' + r.recipeId),
          meal: r.outputConfigId ? foodNameOf(r.outputConfigId) : null,
          mealConfigId: r.outputConfigId,
          portions: r.outputConfigId ? cookFoodInBag(r.outputConfigId) : null,
          sceneId: r.sceneId,
          catchOfTheDay: isCatchOfTheDayRecipe(r),
          inScene: r.sceneId === null || r.sceneId === undefined
            || semantic.sceneId === null || Number(r.sceneId) === Number(semantic.sceneId),
        })),
      };
    },
    get autoRefreshState() {
      const target = lastCreatureSceneId;
      const enter = target !== null ? pickEnterRequest(target) : null;
      return {
        enabled: autoRefresh.enabled,
        mode: autoRefresh.mode,
        delayMs: autoRefresh.delayMs,
        phase: autoRefresh.phase,
        emptyRefreshes: autoRefresh.emptyRefreshes,
        paused: autoRefresh.paused === true,
        nextInMs: autoRefresh.nextAt ? Math.max(0, autoRefresh.nextAt - Date.now()) : null,
        paused: autoRefresh.paused,
        attempts: autoRefresh.attempts,
        completed: autoRefresh.completed,
        failures: autoRefresh.failures,
        lastError: autoRefresh.lastError,
        lastAt: autoRefresh.lastAt,
        targetScene: target,
        auxScene: auxSceneId,
        hasEnter: !!enter,
        hasReturn: !!pickReturnRequest(target),
        hasResync: semantic.sceneId !== null && semantic.sceneId !== undefined,
        syncCmd: SAME_SCENE_SYNC_CMD,
      };
    },
    get rapidSyncState() {
      const scene = semantic.sceneId;
      return {
        enabled: rapidSync.enabled,
        intervalMs: rapidSync.intervalMs,
        sent: rapidSync.sent,
        completed: rapidSync.completed,
        failures: rapidSync.failures,
        waiting: !!rapidSync.waitingAt,
        emptyRuns: rapidSync.emptyRuns || 0,
        lastAt: rapidSync.lastAt,
        lastError: rapidSync.lastError,
        sceneId: scene,
        hasSameScene: scene !== null && scene !== undefined,
        syncCmd: SAME_SCENE_SYNC_CMD,
      };
    },
    get debugState() {
      return {
        enabled: debugInfo.enabled,
        tracePackets: debugInfo.tracePackets,
        seq: debugInfo.seq,
        logs: debugInfo.logs,
        dropped: debugInfo.dropped,
        maxLogs: debugInfo.maxLogs,
        decisions: debugInfo.decisions,
        diagnostics: sceneDiagnostics(),
      };
    },
    setDebug({ enabled, tracePackets, clear } = {}) {
      if (typeof enabled === 'boolean') {
        const changed = debugInfo.enabled !== enabled;
        debugInfo.enabled = enabled;
        if (changed) {
          if (enabled) dlog('debug', 'debug mode enabled');
          else { debugInfo.logs.length = 0; debugInfo.decisions = {
            autoCapture: { at: 0, reason: 'idle', detail: '' },
            autoEat: { at: 0, reason: 'idle', detail: '' },
            autoCook: { at: 0, reason: 'idle', detail: '' },
            rapidSync: { at: 0, reason: 'idle', detail: '' },
            autoRefresh: { at: 0, reason: 'idle', detail: '' },
          }; }
        }
      }
      if (typeof tracePackets === 'boolean') debugInfo.tracePackets = tracePackets;
      if (clear === true) {
        debugInfo.logs.length = 0;
        debugInfo.dropped = 0;
        debugInfo.seq = 0;
      }
      stateDirty = true;
      return api.debugState;
    },
    clearDebugLogs() {
      debugInfo.logs.length = 0;
      debugInfo.dropped = 0;
      return api.debugState;
    },
    onRelayEvent(msg, data) {
      dlog('relay', msg, data);
    },
    setRapidSync({ enabled, intervalMs } = {}) {
      if (typeof enabled === 'boolean') rapidSync.enabled = enabled;
      if (intervalMs !== undefined && Number.isFinite(Number(intervalMs))) {
        rapidSync.intervalMs = Math.max(0, Math.min(5000, Math.round(Number(intervalMs))));
      }
      if (rapidSync.enabled) {
        rapidSync.nextAt = 0;
        rapidSync.waitingSeq = 0;
        rapidSync.waitingAt = 0;
        rapidSync.lastError = null;
        // Mutually exclusive with auto refresh; cancel any stuck phase so
        // rapid sync is never blocked by an old waiting_enter state.
        autoRefresh.enabled = false;
        autoRefresh.phase = 'idle';
        autoRefresh.emptySince = 0;
        autoRefresh.targetScene = null;
        pushEvent('sync', 'rapid 5001 sync enabled');
      } else {
        rapidSync.waitingSeq = 0;
        rapidSync.waitingAt = 0;
      }
      stateDirty = true;
      return api.rapidSyncState;
    },
    triggerRapidSyncNow() {
      if (typeof onInject !== 'function') return { ...api.rapidSyncState, error: 'no injector' };
      if (sceneLoadBusy()) return { ...api.rapidSyncState, error: 'scene is still loading' };
      if (autoRefresh.phase !== 'idle') return { ...api.rapidSyncState, error: 'scene refresh busy' };
      rapidSync.waitingSeq = 0;
      rapidSync.waitingAt = 0;
      rapidSync.nextAt = 0;
      const ok = triggerRapidSync(Date.now());
      return { ...api.rapidSyncState, error: ok ? null : rapidSync.lastError };
    },
    setAutoCapture({ enabled, intervalMs, governorMs, depth, skipPrismatic, unknownPrismaticPolicy, skipSpecialShadow } = {}) {
      let changed = false;
      if (typeof skipPrismatic === 'boolean') { autoCapture.skipPrismatic = skipPrismatic; changed = true; }
      if (unknownPrismaticPolicy === 'catch' || unknownPrismaticPolicy === 'skip') { autoCapture.unknownPrismaticPolicy = unknownPrismaticPolicy; changed = true; }
      if (typeof skipSpecialShadow === 'boolean') { autoCapture.skipSpecialShadow = skipSpecialShadow; changed = true; }
      if (typeof enabled === 'boolean') {
        autoCapture.enabled = enabled;
        changed = true;
      }
      // The UI calls this "Start gap". Accept the legacy governorMs name too,
      // but always update the configured gap and the live governor together.
      const hasInterval = intervalMs !== undefined && intervalMs !== null && Number.isFinite(Number(intervalMs));
      const hasGovernor = governorMs !== undefined && governorMs !== null && Number.isFinite(Number(governorMs));
      const requestedGap = hasInterval ? Number(intervalMs) : (hasGovernor ? Number(governorMs) : null);
      if (requestedGap !== null) {
        const gap = Math.max(CAPTURE_MIN_GAP_MS,
          Math.min(autoCapture.maxGapMs, Math.round(requestedGap)));
        autoCapture.intervalMs = gap;
        autoCapture.governorMs = gap;
        autoCapture.governorFloorMs = CAPTURE_MIN_GAP_MS;
        autoCapture.successStreak = 0;
        autoCapture.capturesSinceLimit = 0;
        autoCapture.paceMs = 0;
        autoCapture.nextAt = 0;
        changed = true;
      }
      if (depth !== undefined && depth !== null && Number.isFinite(Number(depth))) {
        autoCapture.depth = Math.max(1, Math.min(autoCapture.maxDepth, Math.round(Number(depth))));
        changed = true;
      }
      // Re-enabling is the user's way of saying "retry now".
      if (enabled === true) {
        autoCapture.nextAt = 0;
        autoCapture.lastError = null;
        autoCapture.templateRejects = 0;
        autoCapture.templateStale = false;
        autoRefresh.emptyRefreshes = 0;
        autoRefresh.paused = false;
        autoRefresh.nextAt = 0;
      }
      if (changed) stateDirty = true;
      if (autoCapture.enabled) {
        // Do not wait for the polling timer when the user flips the switch or
        // a spawn/position update has made a capture possible.
        try { autoCaptureTick(); } catch (error) { autoCapture.lastError = error.message; }
      }
      return api.autoCaptureState;
    },
    fastTravelTo(pointId) {
      const key = Number(pointId);
      const rec = fastTravel.points.get(key);
      if (!rec) return { ok: false, error: 'unknown fast-travel point ' + key };
      const now = Date.now();
      if (sceneLoadBusy(now)) return { ok: false, error: 'scene is loading, try again in a moment' };
      if (typeof onInject !== 'function') return { ok: false, error: 'no injector' };
      // A teleport supersedes any in-flight scene refresh cycle.
      if (autoRefresh.phase !== 'idle') {
        dlog('refresh', `refresh phase '${autoRefresh.phase}' reset by fast travel to point ${key}`);
        autoRefresh.phase = 'idle';
        autoRefresh.phaseAt = now;
      }
      clearAllCapturePending();
      const body = Buffer.from(rec.bodyHex, 'hex');
      injectCommand(902, body);
      pushEvent('travel', `fast travel to ${rec.label || 'point ' + rec.pointId}${rec.sceneId !== null ? ' (scene ' + rec.sceneId + ')' : ''}`);
      dlog('travel', `injected 902 point ${rec.pointId} body=${rec.bodyHex}`);
      return { ok: true, pointId: rec.pointId, label: rec.label, sceneId: rec.sceneId };
    },
    setFastTravelLabel(pointId, label) {
      const rec = fastTravel.points.get(Number(pointId));
      if (!rec) return null;
      rec.label = String(label || '').slice(0, 40);
      stateDirty = true;
      return { pointId: rec.pointId, label: rec.label };
    },
    deleteFastTravelPoint(pointId) {
      const key = Number(pointId);
      const rec = fastTravel.points.get(key);
      if (!rec) return { ok: false, error: 'unknown fast-travel point ' + key };
      fastTravel.points.delete(key);
      if (fastTravel.lastPointId === key) fastTravel.lastPointId = null;
      stateDirty = true;
      dlog('travel', `deleted fast-travel point ${key}${rec.label ? ' (' + rec.label + ')' : ''}`);
      return { ok: true, pointId: key };
    },
    get fastTravelState() {
      return {
        points: [...fastTravel.points.values()]
          .sort((a, b) => (a.label || '\uffff' + a.pointId).localeCompare(b.label || '\uffff' + b.pointId))
          .map((p) => ({
            pointId: p.pointId, pointGuid: p.pointGuid, label: p.label,
            sceneId: p.sceneId, count: p.count, lastAt: p.lastAt,
          })),
      };
    },
    setAutoGather({ enabled, drops, shells, trees, plants, minerals, chests, rangeM, swingMs, forget } = {}) {
      if (forget === true) {
        autoGather.actions.clear();
        autoGather.verbatim.clear();
        autoGather.pending = null;
        autoGather.lastError = null;
        autoGather.picked = 0;
        autoGather.chopped = 0;
        autoGather.harvested = 0;
        autoGather.failed = 0;
        autoGather.attempts = 0;
        autoGather.paceMs = 0;
        stateDirty = true;
        pushGatherLog({ ok: true, status: 'notice', name: 'auto gather', detail: 'forgot learned actions + reset stats' });
      }
      if (typeof enabled === 'boolean') {
        if (autoGather.enabled && !enabled) autoGather.pending = null;
        autoGather.enabled = enabled;
      }
      for (const [k, v] of Object.entries({ drops, shells, trees, plants, minerals, chests })) {
        if (typeof v === 'boolean') autoGather[k] = v;
      }
      if (Number.isFinite(Number(rangeM))) autoGather.rangeM = Math.max(0, Math.min(500, Math.round(Number(rangeM))));
      if (Number.isFinite(Number(swingMs))) autoGather.swingMs = Math.max(120, Math.min(2000, Math.round(Number(swingMs))));
      if (autoGather.enabled) { autoGather.nextAt = 0; autoGather.lastError = null; }
      return api.autoGatherState;
    },
    startGatherLearn(category) {
      const cat = String(category || '');
      if (!['drop', 'shell', 'plant', 'tree', 'mineral', 'chest', 'water'].includes(cat)) {
        return { ok: false, error: 'unknown learn category' };
      }
      autoGather.learn = { category: cat, at: Date.now(), done: null, error: null };
      autoGather.lastError = null;
      autoWater.lastError = null;
      pushGatherLog({ ok: true, status: 'learn-arm', name: cat, guid: '', detail: `waiting for one manual ${cat} action` });
      return { ok: true, learn: api.gatherLearnState };
    },
    cancelGatherLearn() {
      autoGather.learn = { category: null, at: 0, done: null, error: null };
      return api.gatherLearnState;
    },
    get gatherLearnState() {
      return {
        category: autoGather.learn.category,
        at: autoGather.learn.at,
        done: autoGather.learn.done,
      };
    },
    get autoGatherState() {
      const counts = {};
      for (const node of gatherNodes.values()) counts[node.category] = (counts[node.category] || 0) + 1;
      const templates = [];
      for (const list of autoGather.actions.values()) {
        for (const t of list) templates.push({
          cmd: t.cmd, cmdName: cmdName(t.cmd), category: t.category, at: t.at,
          slot: t.sig ? t.sig.slot : null, wins: t.wins, losses: t.losses,
        });
      }
      const pg = autoGather.pending;
      return {
        enabled: autoGather.enabled,
        drops: autoGather.drops,
        shells: autoGather.shells,
        trees: autoGather.trees,
        plants: autoGather.plants,
        minerals: autoGather.minerals,
        chests: autoGather.chests,
        rangeM: autoGather.rangeM,
        swingMs: autoGather.swingMs,
        paceMs: autoGather.paceMs || 0,
        picked: autoGather.picked,
        chopped: autoGather.chopped,
        harvested: autoGather.harvested,
        failed: autoGather.failed,
        attempts: autoGather.attempts,
        nodeCounts: counts,
        templates,
        learnedCategories: [...autoGather.actions.keys()],
        verbatimCount: autoGather.verbatim.size,
        learn: api.gatherLearnState,
        pending: pg ? { cmd: pg.cmd, guid: pg.guid, name: pg.name, category: pg.category, swings: pg.swings, acked: pg.acked } : null,
        lastError: autoGather.lastError,
        log: gatherLog.slice(-14).reverse(),
      };
    },
    setAutoWater({ enabled, rangeM, batch, intervalMs, forget } = {}) {
      if (forget === true) {
        autoWater.itemGuid = null;
        autoWater.itemNum = 1;
        autoWater.templateHex = null;
        autoWater.learnedAt = 0;
        autoWater.pending = null;
        autoWater.lastError = null;
        stateDirty = true;
        pushGatherLog({ ok: true, status: 'notice', name: 'auto water', detail: 'forgot watering action' });
      }
      if (typeof enabled === 'boolean') {
        if (autoWater.enabled && !enabled) autoWater.pending = null;
        autoWater.enabled = enabled;
      }
      if (Number.isFinite(Number(rangeM))) autoWater.rangeM = Math.max(1, Math.min(60, Math.round(Number(rangeM))));
      if (Number.isFinite(Number(batch))) autoWater.batch = Math.max(1, Math.min(30, Math.round(Number(batch))));
      if (Number.isFinite(Number(intervalMs))) autoWater.intervalMs = Math.max(120, Math.min(5000, Math.round(Number(intervalMs))));
      if (autoWater.enabled) {
        autoWater.nextAt = 0;
        if (!autoWater.itemGuid) autoWater.lastError = 'water one flower manually once to learn the watering action';
        else autoWater.lastError = null;
      }
      return api.autoWaterState;
    },
    get autoWaterState() {
      const now = Date.now();
      let candidates = 0;
      for (const n of gatherNodes.values()) {
        if (n.category !== 'plant' || !n.flower || n.flower.watered !== false) continue;
        if (distanceToNode(n) <= (autoWater.rangeM || 8)) candidates += 1;
      }
      const pw = autoWater.pending;
      return {
        enabled: autoWater.enabled,
        rangeM: autoWater.rangeM,
        batch: autoWater.batch,
        intervalMs: autoWater.intervalMs,
        learned: !!autoWater.itemGuid && !!autoWater.templateHex,
        learnedAt: autoWater.learnedAt,
        itemGuid: autoWater.itemGuid,
        attempts: autoWater.attempts,
        watered: autoWater.watered,
        failed: autoWater.failed,
        candidates,
        pending: pw ? { count: pw.guids.length, at: pw.at, ageMs: now - pw.at } : null,
        lastError: autoWater.lastError,
      };
    },
    setAutoEat({ enabled, thresholdPct } = {}) {
      if (typeof enabled === 'boolean') autoEat.enabled = enabled;
      if (Number.isFinite(Number(thresholdPct))) {
        autoEat.thresholdPct = Math.max(1, Math.min(90, Math.round(Number(thresholdPct))));
      }
      if (autoEat.enabled) { autoEat.nextAt = 0; autoEat.lastError = null; }
      return api.autoEatState;
    },
    cookNow(recipeId = null) { return requestCookNow(recipeId); },
    setReloadMode(mode) {
      const want = applyReloadMode(mode);
      stateDirty = true;
      pushEvent('sync', `scene reload mode -> ${want}`);
      return { mode: want, rapidSync: rapidSync.enabled, autoRefresh: autoRefresh.enabled };
    },
    setAutoMaster(enabled) {
      const on = enabled === true;
      if (on) {
        autoCapture.enabled = true;
        autoCapture.nextAt = 0;
        autoCapture.templateStale = false;
        autoCapture.templateRejects = 0;
        autoCapture.lastError = null;
        autoEat.enabled = true;
        autoEat.nextAt = 0;
        autoCook.enabled = true;
        autoCook.nextAt = 0;
        autoGather.enabled = true;
        autoGather.pending = null;
        autoWater.enabled = true;
        autoWater.pending = null;
      } else {
        autoCapture.enabled = false;
        autoCapture.pending = null;
        clearAllCapturePending();
        autoEat.enabled = false;
        autoEat.preparedGuid = null;
        autoEat.pendingGuid = null;
        autoEat.pendingUntil = 0;
        autoCook.enabled = false;
        autoCook.pending = null;
        autoGather.enabled = false;
        autoGather.pending = null;
        autoWater.enabled = false;
        autoWater.pending = null;
        applyReloadMode('off');
      }
      stateDirty = true;
      pushEvent('auto', `automation master ${on ? 'ON' : 'OFF'}`);
      if (on && !keyReady) {
        pushEvent('auto', 'waiting for game login/session key - keep mheiris running, then launch the game and enter the planet');
      } else if (on && semantic.sceneId === null) {
        pushEvent('auto', 'session connected, waiting for scene data - enter the planet or use reload refresh');
      }
      return api.autoMasterState;
    },
    get autoMasterState() {
      const parts = {
        capture: autoCapture.enabled === true,
        eat: autoEat.enabled === true,
        cook: autoCook.enabled === true,
        gather: autoGather.enabled === true,
        water: autoWater.enabled === true,
        reload: rapidSync.enabled === true || autoRefresh.enabled === true,
      };
      const enabled = Object.values(parts).some(Boolean);
      return { enabled, ...parts };
    },
    applyDefaultLoop() {
      autoCapture.enabled = DEFAULT_LOOP.captureEnabled;
      autoCapture.intervalMs = DEFAULT_LOOP.captureGapMs;
      autoCapture.governorMs = DEFAULT_LOOP.captureGapMs;
      autoCapture.nextAt = 0;
      autoCapture.templateRejects = 0;
      autoCapture.templateStale = false;
      autoCapture.lastError = null;

      autoEat.enabled = DEFAULT_LOOP.eatEnabled;
      autoEat.thresholdPct = DEFAULT_LOOP.eatThresholdPct;
      autoEat.nextAt = 0;
      autoEat.lastError = null;

      autoCook.enabled = DEFAULT_LOOP.cookEnabled;
      autoCook.reserve = DEFAULT_LOOP.cookReserve;
      autoCook.nextAt = 0;

      autoRefresh.delayMs = DEFAULT_LOOP.refreshDelayMs;
      applyReloadMode(DEFAULT_LOOP.reloadMode);

      stateDirty = true;
      pushEvent('defaults', `standard loop: capture + ${DEFAULT_LOOP.eatThresholdPct}% eat + cook ${DEFAULT_LOOP.cookReserve} + ${DEFAULT_LOOP.reloadMode} reload`);
      return {
        captureEnabled: autoCapture.enabled,
        captureGapMs: autoCapture.intervalMs,
        eatEnabled: autoEat.enabled,
        eatThresholdPct: autoEat.thresholdPct,
        cookEnabled: autoCook.enabled,
        cookReserve: autoCook.reserve,
        reloadMode: reloadMode(),
        refreshDelayMs: autoRefresh.delayMs,
      };
    },
    get defaultLoop() { return { ...DEFAULT_LOOP }; },
    setAutoCook({ enabled, intervalMs, reserve, forget } = {}) {
      if (forget === true) {
        autoCook.cmd = null;
        autoCook.mode = 'batch';
        autoCook.wireStyle = 'grouped';
        autoCook.recipeId = null;
        autoCook.stoveGuid = null;
        autoCook.sceneId = null;
        autoCook.stovePos = null;
        autoCook.groups = [];
        autoCook.ingredients = [];
        autoCook.outputConfigId = null;
        autoCook.outputCount = 0;
        autoCook.templateHex = null;
        autoCook.learnedAt = 0;
        autoCook.learnedFrom = null;
        autoCook.pending = null;
        autoCook.pendingAt = 0;
        autoCook.pendingUntil = 0;
        autoCook.nextAt = 0;
        autoCook.lastError = null;
        autoCook.recipes.clear();
        pushEvent('cook', 'forgot learned cook recipe');
      }
      if (typeof enabled === 'boolean') autoCook.enabled = enabled;
      if (intervalMs !== undefined && Number.isFinite(Number(intervalMs))) {
        autoCook.intervalMs = Math.max(200, Math.min(15000, Math.round(Number(intervalMs))));
      }
      if (reserve !== undefined && Number.isFinite(Number(reserve))) {
        autoCook.reserve = Math.max(0, Math.min(50, Math.round(Number(reserve))));
        stateDirty = true;
      }
      if (autoCook.enabled) {
        if (autoCook.cmd === null || autoCook.recipeId === null) {
          autoCook.lastError = 'cook one dish manually once to learn the recipe request';
        } else {
          autoCook.nextAt = 0;
          autoCook.lastError = null;
        }
        if (autoCook.outputConfigId !== null && autoCook.outputConfigId !== undefined) {
          if (!autoEat.food || autoEat.food.configId !== autoCook.outputConfigId) {
            autoEat.food = { ...(autoEat.food || {}), guid: null, configId: autoCook.outputConfigId };
          }
        }
      }
      stateDirty = true;
      return api.autoCookState;
    },
    setAutoRefresh({ enabled, mode, delayMs } = {}) {
      if (typeof enabled === 'boolean') autoRefresh.enabled = enabled;
      if (enabled === true && rapidSync.enabled) {
        rapidSync.enabled = false;
        rapidSync.waitingSeq = 0;
        rapidSync.waitingAt = 0;
      }
      if (mode === 'switch' || mode === 'resync') autoRefresh.mode = mode;
      if (delayMs !== undefined && Number.isFinite(Number(delayMs))) {
        autoRefresh.delayMs = Math.max(500, Math.min(15000, Math.round(Number(delayMs))));
        autoRefresh.emptySince = 0;
      }
      if (!autoRefresh.enabled) {
        autoRefresh.emptySince = 0;
        autoRefresh.emptyRefreshes = 0;
        autoRefresh.paused = false;
        autoRefresh.nextAt = 0;
        // A disabled refresh must never leave a stale phase behind: the
        // capture/gather engines treat phase != idle as "busy".
        autoRefresh.phase = 'idle';
        autoRefresh.targetScene = null;
        autoRefresh.phaseAt = 0;
      } else {
        autoRefresh.emptySince = 0;
        autoRefresh.emptyRefreshes = 0;
        autoRefresh.paused = false;
        autoRefresh.nextAt = 0;
        autoRefresh.lastError = null;
      }
      stateDirty = true;
      return api.autoRefreshState;
    },
    refreshSceneNow(opts = {}) {
      if (autoRefresh.phase !== 'idle') return { ...api.autoRefreshState, busy: true };
      if (sceneLoadBusy()) return { ...api.autoRefreshState, error: 'scene is still loading' };
      if (typeof onInject !== 'function') return { ...api.autoRefreshState, error: 'no injector' };
      const scene = semantic.sceneId;
      const target = lastCreatureSceneId;
      if (scene === null || target === null) return { ...api.autoRefreshState, error: 'scene not known yet' };
      const now = Date.now();
      autoRefresh.emptyRefreshes = 0;
      autoRefresh.paused = false;
      autoRefresh.nextAt = 0;
      autoRefresh.lastError = null;
      if (scene !== target) {
        const body = pickReturnRequest(target);
        if (!body) return { ...api.autoRefreshState, error: 'no return request for scene' };
        autoRefresh.resyncSeq = sceneLoadSeq;
        injectCommand(902, body);
        autoRefresh.targetScene = target;
        autoRefresh.phase = 'waiting_return';
        autoRefresh.phaseAt = now;
        autoRefresh.attempts += 1;
        pushEvent('refresh', `returning from scene ${scene} to ${target}`);
        return api.autoRefreshState;
      }
      const requested = opts && (opts.mode === 'resync' || opts.mode === 'switch') ? opts.mode : autoRefresh.mode;
      const started = requested === 'switch'
        ? startSwitchRefresh(now, target, 'manual')
        : startResyncRefresh(now, target, 'manual');
      if (!started) return { ...api.autoRefreshState, error: 'no scene refresh request learned yet' };
      return api.autoRefreshState;
    },
    getCaptureLog() {
      return captureLog.slice();
    },
    getCreatures() {
      refreshLocalTables();
      return [...creatures.values()].map((c) => ({
        guid: c.guid, configId: c.configId, type: c.type, kind: c.kind, name: c.name,
        nameZh: c.nameZh || null, py: c.py || null, displayName: c.displayName || c.nameZh || c.name,
        speciesRarity: c.speciesRarity || null, rarity: c.rarity || null,
        qualityRank: c.qualityRank === undefined ? null : c.qualityRank,
        sizeScale: c.sizeScale === undefined ? null : c.sizeScale,
        sizeStar: c.sizeStar === undefined ? null : c.sizeStar,
        icon: c.icon || null,
        prismatic: c.prismatic === undefined ? null : c.prismatic,
        prismaticSource: c.prismaticSource || null, codex: c.codex || null,
        x: c.x, y: c.y, z: c.z, yaw: c.yaw, plane: c.plane,
        distance: Number.isFinite(distanceToCreature(c)) ? distanceToCreature(c) : null,
      }));
    },
    getRadar({ radius = 60 } = {}) {
      let px = playerPos ? playerPos.x : null;
      let pz = playerPos ? playerPos.z : null;
      let pyaw = null;
      if (playerEntityId !== null) {
        const pe = entities.get(String(playerEntityId));
        if (pe && typeof pe.x === 'number' && typeof pe.z === 'number') { px = pe.x; pz = pe.z; }
        if (pe && typeof pe.yaw === 'number') pyaw = pe.yaw;
      }
      const now = Date.now();
      const points = [];
      const seenIds = new Set();
      for (const c of creatures.values()) {
        if (c.x === null || c.z === null) continue;
        seenIds.add(c.guid);
        points.push({
          id: c.guid, x: c.x, y: c.y, z: c.z, kind: c.kind, name: c.name,
          nameZh: c.nameZh || null, py: c.py || null, displayName: c.displayName || c.nameZh || c.name,
          speciesRarity: c.speciesRarity || null, rarity: c.rarity || null,
          qualityRank: c.qualityRank === undefined ? null : c.qualityRank,
          sizeScale: c.sizeScale === undefined ? null : c.sizeScale,
          sizeStar: c.sizeStar === undefined ? null : c.sizeStar,
          icon: c.icon || null,
          prismatic: c.prismatic === undefined ? null : c.prismatic,
          prismaticSource: c.prismaticSource || null, codex: c.codex || null,
          configId: c.configId, creature: true,
        });
      }
      for (const e of entities.values()) {
        if (e.id === playerEntityId || e.x === null || e.z === null) continue;
        if (seenIds.has(e.id)) continue;
        if (now - e.lastSeen > 120000) continue;
        points.push({ id: e.id, x: e.x, y: e.y, z: e.z, yaw: e.yaw, kind: e.kind, name: e.name });
      }
      return { radius, player: px === null ? null : { x: px, z: pz, yaw: pyaw }, points };
    },
    get playerState() { return { uid: playerUid, name: playerName, pos: playerPos, entityId: playerEntityId, guid: playerGuid ? playerGuid.toString() : null }; },
    setKey(nextKey) { setActiveKey(nextKey); },
    setKeys(next) { setKeys(next || {}); },
    getKeyInfo() {
      return {
        hasKey: !!(key && key.length),
        hasKey2: !!(key2 && key2.length),
        flag: keyFlag,
        activeKeyC2S: activeKeyC2S === key ? 1 : (key2 && activeKeyC2S === key2 ? 2 : 0),
        activeKeyS2C: activeKeyS2C === key ? 1 : (key2 && activeKeyS2C === key2 ? 2 : 0),
        framesWithKey,
        keyFailures,
        keyReady,
        derivedK0: !!derivedKey,
        hasBootstrapKey: !!bootstrapKey,
      };
    },
    get keyReady() { return keyReady; },
    xorOut(buf) { const k = activeKeyC2S || key || derivedKey || bootstrapKey; return k ? xorKeystream(buf, k) : buf; },
    captureOnce(guid, opts) { return captureOnce(guid, opts || {}); },
    getPrismaticRulesState() { refreshLocalTables(true); const r = prismaticRulesState(); return { enabled: r.enabled, validated: r.validated, ruleCount: r.rules.length, source: r.source || null }; },
    refreshLocalTables() { refreshLocalTables(true); return true; },
    getEntitySamples() { return entitySampleBuf ? entitySampleBuf.slice() : []; },
    applySceneBody(body) { try { applySceneData(body); return creatures.size; } catch (error) { log(`[decoder] applySceneBody failed: ${error.message}`); return -1; } },
    nextClientSn() { return streams.c2s.nextSn; },
    isSceneLoadingNow() { return sceneLoadBusy(); },
    isStealthHideNow() { return stealthHide; },
    peekServerCmd(data) {
      try {
        if (!data || data.length < 4) return null;
        const s2cKey = activeKeyS2C || key || derivedKey || bootstrapKey;
        const head = s2cKey ? xorKeystream(data.subarray(0, Math.min(data.length, 12)), s2cKey) : data.subarray(0, Math.min(data.length, 12));
        if (head.length < 4 || head.readUInt16LE(0) !== FRAME_HEAD_MAGIC) return null;
        return head.readUInt16BE(2);
      } catch { return null; }
    },
    harmlessWireFrame() {
      const head = buildHead({ rpcId: 0, clientSequenceId: 0, sentMs: Date.now() });
      // Empty SceneEntityRemoveNotify (5017): a valid s2c notify that removes
      // nothing, used to replace hidden scene packets without leaving KCP sn gaps.
      const frame = buildFrame(5017, head, Buffer.alloc(0));
      const s2cKey = activeKeyS2C || key || derivedKey || bootstrapKey;
      return s2cKey ? xorKeystream(frame, s2cKey) : frame;
    },
    consumeSuppressServerFrame() { const v = suppressServerPacket; suppressServerPacket = false; return v; },
    allowInjectWhileSceneLoading() { return allowInjectDuringSceneLoad; },
    injectRaw(cmdId, body, opts = {}) {
      if (typeof onInject !== 'function') return null;
      headState.rpcId += 1;
      headState.clientSequenceId += 1;
      const rpcId = headState.rpcId;
      const head = buildHead({
        rpcId: opts.noRpcId ? null : rpcId,
        clientSequenceId: headState.clientSequenceId,
        sentMs: Date.now(),
      });
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body || ''), 'base64');
      const frame = buildFrame(Number(cmdId), head, buf);
      onInject(frame);
      return { cmdId: Number(cmdId), rpcId, bytes: frame.length };
    },
    getKey() { return activeKeyC2S || key; },
    flush() { return flush(); },
    registerCommand(cmdId, schema) { commandSchemas.set(Number(cmdId), schema); },
    get counters() { return counters; },
    // exposed for tests / tools
    _internals: { readLocation, resolveEntityCfg, buildAttackBody },
  };
  return api;
}

export default createDecoder;
