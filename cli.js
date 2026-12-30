#!/usr/bin/env node
// mheiris - single-process launcher for the Petit Planet companion.
//
// Runs the relay (server/src/relay.js) and the WinDivert capture proxy
// (client/local-proxy.js) inside ONE node process. No HTTP dashboard, no extra
// windows: double click "mheiris.cmd" and everything happens in this console.
//
// Usage:
//   node cli.js [--game PetitPlanet] [--port 9443] [--udp-port 40000]
//               [--dump file] [--verbose] [--relay-only] [--no-prompt]
//
// Then type `help` at the prompt for runtime commands.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HEREDIR = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(HEREDIR, 'client-config.json');
const STATE_PATH = path.join(HEREDIR, 'server', 'state-cache.json');

const C = {
  reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m',
  green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m', cyan: '\x1b[36m',
};
// Old console code pages cannot render block glyphs. Set PP_ASCII_UI=1 to force
// the ASCII fallback if the stamina bar ever looks like garbage.
const asciiSafe = process.env.PP_ASCII_UI === '1';

// PP_FORCE_TTY lets the panel renderer be exercised from a pipe (tests).
// The panel follows the real terminal; PP_LOG is an independent mirror and must
// never switch the panel off, or the shipped launcher (which always sets PP_LOG
// to keep a support log) would silently lose the live status panel.
const tty = process.stdout.isTTY === true || process.env.PP_FORCE_TTY === '1';
const color = tty ? C : { reset: '', dim: '', bold: '', green: '', yellow: '', red: '', cyan: '' };

// Mirror real log lines (not the live panel) into a plain-text file. Used by
// "Troubleshoot-mheiris.cmd" so a user can send one file when asking for help.
// Written synchronously: a buffered stream loses its tail when the process
// exits, which used to leave an empty or truncated support log.
let logFilePath = null;
function attachLogFile(file) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');        // truncate any previous run
    logFilePath = file;
  } catch {
    logFilePath = null;
  }
}

function fileLog(text) {
  if (!logFilePath) return;
  try { fs.appendFileSync(logFilePath, text + '\n'); } catch { /* logging must never break the tool */ }
}

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch { return {}; }
}

function parseArgs(argv) {
  const cfg = loadConfig();
  const args = {
    game: (cfg.gameProcess || 'PetitPlanet').replace(/\.exe$/i, ''),
    port: Number(cfg.relayPort) || 9443,
    udpPort: Number(cfg.udpBindPort) || 40000,
    token: cfg.token || process.env.PP_TUNNEL_TOKEN || null,
    dump: null,
    replay: null,
    keyFile: null,
    redactSupport: null,
    redactOut: null,
    verbose: false,
    relayOnly: false,
    web: true,
    webPort: Number(cfg.webPort) || 0,
    open: true,
    prompt: true,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`missing value for ${a}`);
      return argv[i];
    };
    if (a === '--game') args.game = next().replace(/\.exe$/i, '');
    else if (a === '--port') args.port = Number(next());
    else if (a === '--udp-port') args.udpPort = Number(next());
    else if (a === '--token') args.token = next();
    else if (a === '--dump') args.dump = path.resolve(next());
    else if (a === '--replay') args.replay = path.resolve(next());
    else if (a === '--key-file') args.keyFile = path.resolve(next());
    else if (a === '--redact-support') args.redactSupport = path.resolve(next());
    else if (a === '--redact-out') args.redactOut = path.resolve(next());
    else if (a === '--verbose' || a === '-v') args.verbose = true;
    else if (a === '--relay-only') args.relayOnly = true;
    else if (a === '--web-port') args.webPort = Number(next());
    else if (a === '--no-web') args.web = false;
    else if (a === '--no-open') args.open = false;
    else if (a === '--no-prompt') args.prompt = false;
    else if (a === '-h' || a === '--help') args.help = true;
    else throw new Error(`unknown option: ${a}`);
  }
  return args;
}

const HELP = `mheiris - Petit Planet companion

  node cli.js [options]

  --game <name>      game process name (default PetitPlanet)
  --port <n>         relay TCP port (default 9443)
  --udp-port <n>     relay egress UDP port, 40000-40099 (default 40000)
  --token <s>        tunnel token (default from client-config.json)
  --dump <file>      record forwarded UDP payloads as JSONL
  --replay <file>    replay a dump JSONL offline (no capture, no relay, no web)
  --key-file <file>  XOR key table for --replay (default server/keys-key1.bin)
  --redact-support <file>  redact tokens/keys/UIDs in a support report in place
  --redact-out <file>      write the redacted report here instead of in place
  --verbose, -v      log every frame
  --relay-only       start the relay only (no game capture)
  --web-port <n>     local web radar port, 0 = random free port (default 0)
  --no-web           do not start the local web radar
  --no-open          do not open the browser automatically
  --no-prompt        no interactive prompt (status lines only)
  -h, --help         this text
`;

const started = Date.now();
let relay = null;
let proxy = null;
let webRadar = null;
let promptRl = null;
let shuttingDown = false;

function uptime() {
  const s = Math.floor((Date.now() - started) / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h > 0 ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m${String(sec).padStart(2, '0')}s`;
}

function stamp() {
  return new Date().toTimeString().slice(0, 8);
}

function log(msg, level = 'info') {
  const tag = level === 'ok' ? `${color.green}OK ${color.reset}`
    : level === 'warn' ? `${color.yellow}! ${color.reset}`
      : level === 'err' ? `${color.red}x ${color.reset}`
        : `${color.dim}. ${color.reset}`;
  clearStatus();
  process.stdout.write(`${color.dim}${stamp()}${color.reset} ${tag}${msg}\n`);
  fileLog(`${stamp()} [${level}] ${msg}`);
  redrawPrompt();
}

// ---- terminal UI ------------------------------------------------------------
// A compact multi-line panel redrawn in place under the command prompt, with
// an event log streaming above it. Nothing scrolls away while it runs.
const BLOCK_LINES = 7;
let blockDrawn = 0;
let statusTimer = null;
let seenEventStamp = 0;
let lastRendered = '';

function stripAnsi(s) {
  return String(s).replace(/\x1b\[[0-9;]*m/g, '');
}

// Pad to a visible width, ignoring colour escapes.
function padVisible(text, width) {
  const len = stripAnsi(text).length;
  return len >= width ? text : text + ' '.repeat(width - len);
}

function termWidth() {
  return Math.max(48, Math.min(120, process.stdout.columns || 90));
}

function eraseBlock() {
  if (!tty || blockDrawn === 0) return;
  // The cursor sits at the end of the last panel line: go up to the first line
  // and wipe everything from there down.
  const up = blockDrawn - 1;
  process.stdout.write((up > 0 ? `\x1b[${up}A` : '') + '\r\x1b[0J');
  blockDrawn = 0;
}

function drawBlock(lines) {
  if (!tty) return;
  if (blockDrawn === 0) {
    // First paint: start on a fresh line so the panel does not overwrite the
    // shell's echoed prompt.
    process.stdout.write('\r\n');
  } else {
    eraseBlock();
  }
  const w = termWidth();
  const out = [];
  for (const line of lines) out.push(padVisible(line, w));
  // Join the rows but add no trailing newline: the cursor must rest at the end
  // of the last panel line so erasing N lines lands on the top of the panel.
  process.stdout.write(out.join('\n'));
  blockDrawn = lines.length;
  redrawPrompt();
}

function redrawPrompt() {
  if (!tty || !promptRl) return;
  promptRl.prompt(true);
}

// Called before printing anything permanent: lift the panel, print, redraw.
function clearStatus() {
  eraseBlock();
}

function printAbove(text) {
  // Wipe the panel first (parking the cursor where the panel started), then
  // print the event there. Clearing the screen invalidates the render cache so
  // the next renderPanel always repaints instead of assuming it is still drawn.
  eraseBlock();
  lastRendered = '';
  process.stdout.write(text + '\n');
}

function readStatus() {
  if (!relay || !relay.decoder) return null;
  const d = relay.decoder;
  const cap = d.autoCaptureState || {};
  const eat = d.autoEatState || {};
  const cook = d.autoCookState || {};
  const ref = d.autoRefreshState || {};
  const rapid = d.rapidSyncState || {};
  const gath = d.autoGatherState || {};
  const wat = d.autoWaterState || {};
  const snap = {};
  try { Object.assign(snap, d.snapshot() || {}); } catch { /* ignore */ }
  let bag = 0;
  try { bag = eat.bagItems ?? 0; } catch { /* ignore */ }
  let frames = 0;
  try { frames = Array.isArray(d.recentFrames) ? d.recentFrames.length : 0; } catch { /* ignore */ }
  return {
    keyReady: snap.keyReady === true,
    gameFrames: snap.gameFrames ?? 0,
    opaque: snap.opaqueSync ?? 0,
    sceneId: snap.sceneId ?? null,
    entities: snap.sceneEntities ?? 0,
    creatures: snap.creatures ?? 0,
    capEnabled: !!cap.enabled,
    captured: cap.captured || 0,
    failed: cap.failed || 0,
    rateLimited: cap.rateLimited || 0,
    stale: cap.templateStale === true,
    seeded: cap.templateSeeded === true,
    governor: cap.governorMs ?? 0,
    depth: cap.depth ?? 1,
    capError: cap.lastError || null,
    eatEnabled: !!eat.enabled,
    fed: eat.fed || 0,
    stamina: eat.staminaPoints ?? null,
    staminaLimit: eat.staminaLimit ?? null,
    threshold: eat.threshold ?? null,
    thresholdPct: eat.thresholdPct ?? 15,
    foods: eat.knownFoods || 0,
    hasQuickFood: eat.hasQuickFood === true,
    eatError: eat.lastError || null,
    cookEnabled: !!cook.enabled,
    cooked: cook.completed || 0,
    cookFailed: cook.failures || 0,
    dishes: cook.dishes || [],
    cookPending: !!cook.pending,
    cookError: cook.lastError || null,
    cookShortOn: cook.shortOn || null,
    reserve: cook.reserve ?? 1,
    reloadMode: rapid.enabled ? 'rapid' : (ref.enabled ? 'refresh' : 'off'),
    rapidEnabled: !!rapid.enabled,
    rapidDone: rapid.completed || 0,
    rapidFail: rapid.failures || 0,
    rapidWaiting: !!rapid.waiting,
    refEnabled: !!ref.enabled,
    refPhase: ref.phase || 'idle',
    refPaused: ref.paused === true,
    refNextIn: ref.nextInMs,
    emptyRuns: ref.emptyRefreshes || 0,
    refError: ref.lastError || null,
    frames,
    bag,
    gatherEnabled: !!gath.enabled,
    gatherCounts: gath.nodeCounts || {},
    gatherLearned: gath.learnedCategories || [],
    gatherPicked: gath.picked || 0,
    gatherChopped: gath.chopped || 0,
    gatherHarvested: gath.harvested || 0,
    gatherFailed: gath.failed || 0,
    gatherError: gath.lastError || null,
    gatherLearn: gath.learn || null,
    waterEnabled: !!wat.enabled,
    waterLearned: wat.learned === true,
    waterCandidates: wat.candidates || 0,
    waterWatered: wat.watered || 0,
    waterFailed: wat.failed || 0,
    waterError: wat.lastError || null,
  };
}

function onOff(v) {
  return v ? `${color.green}ON ${color.reset}` : `${color.dim}off${color.reset}`;
}

// Right-aligned prefs like "eats at 6" so columns stay tidy.
// Coloured status word with a fixed width so the columns line up.
function statusWord(on, text) {
  const padded = (text + ' ').padEnd(9);
  return on ? `${color.green}${padded}${color.reset}` : `${color.dim}${padded}${color.reset}`;
}

// One aligned row: "  capture  ON     12 caught   2 miss   500ms gap"
// `value` is already coloured; `notes` are dimmed and joined.
function panelRow(label, on, value, notes) {
  const cleanNote = (notes || []).filter(Boolean).join(`${color.dim} - ${color.reset}`);
  const left = `  ${color.bold}${label.padEnd(8)}${color.reset}${statusWord(on, on ? 'ON' : 'off')}${value}`;
  return cleanNote ? `${left}  ${color.dim}${cleanNote}${color.reset}` : left;
}

// A vs B progress like "12/3" is meaningless without units. Show the number that
// matters and describe the relationship in words.
function dishProgress(portions, reserve) {
  if (portions === null || portions === undefined) {
    return { text: `${color.dim}stock unknown${color.reset}`, low: false, hint: '' };
  }
  const low = typeof portions === 'number' && portions <= reserve;
  const text = `${color.bold}${portions}${color.reset}${color.dim} in bag`
    + `${color.reset} ${color.dim}(keep ${reserve})${color.reset}`;
  const hint = low && typeof portions === 'number'
    ? (portions === reserve ? 'will cook' : `${reserve - portions + 1} short`)
    : '';
  return { text, low, hint };
}

function buildPanel(st) {
  if (!st) {
    return [
      `${color.bold} mheiris${color.reset} ${color.dim}${uptime()}${color.reset}`,
      '',
      `  ${color.dim}waiting for the game's first packet...${color.reset}`,
    ];
  }

  const rule = `${color.dim}${'-'.repeat(Math.max(30, Math.min(68, termWidth() - 2)))}${color.reset}`;

  // ---- header: identity, then where we are ----
  const scene = st.sceneId ?? '-';
  const header = `${color.bold}${color.cyan} mheiris${color.reset}`
    + `  ${color.dim}${uptime()}${color.reset}`
    + `   ${color.dim}scene${color.reset} ${scene}`
    + `   ${color.dim}creatures${color.reset} ${st.creatures > 0 ? color.cyan + st.creatures + color.reset : color.dim + '0' + color.reset}`
    + `   ${color.dim}bag${color.reset} ${st.bag}`;

  // ---- capture ----
  const capNotes = [];
  if (st.failed) capNotes.push(`${st.failed} missed`);
  if (st.rateLimited) capNotes.push(`${color.yellow}${st.rateLimited} throttled${color.reset}`);
  if (st.governor) capNotes.push(`${st.governor}ms apart`);
  let capMain = `${color.green}${st.captured}${color.reset}${color.dim} caught${color.reset}`;
  if (st.stale) {
    capMain = `${color.red}PAUSED${color.reset}`;
    capNotes.unshift(`${color.red}catch one by hand${color.reset}`);
  } else if (st.seeded) {
    capNotes.push('learning your catch');
  }

  // ---- cook ----
  const dishes = st.dishes || [];
  const focus = dishes.find((d) => d.catchOfTheDay) || dishes[0];
  let cookMain;
  const cookNotes = [];
  if (st.cookEnabled && focus) {
    const p = dishProgress(focus.portions, st.reserve);
    cookMain = `${p.low ? color.yellow : color.reset}${focus.meal || focus.name || 'dish'}${color.reset}  ${p.text}`;
    if (p.hint) cookNotes.push(`${color.yellow}${p.hint}${color.reset}`);
    if (st.cookPending) cookNotes.push(`${color.cyan}cooking${color.reset}`);
    else if (st.cookShortOn) cookNotes.push(`${color.yellow}out of ${st.cookShortOn}${color.reset}`);
    if (st.cooked) cookNotes.push(`${st.cooked} made`);
    if (st.cookFailed) cookNotes.push(`${color.yellow}${st.cookFailed} failed${color.reset}`);
  } else if (st.cookEnabled) {
    cookMain = `${color.dim}no recipe yet${color.reset}`;
    cookNotes.push('cook one dish by hand');
  } else {
    cookMain = `${color.dim}${dishes.length} recipe${dishes.length === 1 ? '' : 's'} known${color.reset}`;
  }

  // ---- eat ----
  const stam = st.stamina === null ? null : st.stamina;
  const lim = st.staminaLimit || null;
  const foodText = st.foods > 0 ? `${st.foods} food`
    : (st.hasQuickFood ? 'meal equipped' : 'no food');
  let eatMain;
  const eatNotes = [];
  if (stam !== null && lim) {
    // A tiny bar makes the remaining stamina obvious at a glance.
    const frac = Math.max(0, Math.min(1, stam / lim));
    const cells = 8;
    const filled = Math.round(frac * cells);
    const barColor = frac <= 0.15 ? color.red : frac <= 0.35 ? color.yellow : color.green;
    const onChar = asciiSafe ? '=' : '\u2588';
    const offChar = asciiSafe ? '.' : '\u2591';
    const bar = `${barColor}${onChar.repeat(filled)}${color.dim}${offChar.repeat(cells - filled)}${color.reset}`;
    eatMain = `${bar} ${color.bold}${stam}${color.reset}${color.dim}/${lim}${color.reset}`;
    if (st.threshold) eatNotes.push(`eats at ${st.threshold}`);
  } else {
    eatMain = `${color.dim}stamina unknown${color.reset}`;
  }
  eatNotes.push(foodText);
  if (st.fed) eatNotes.push(`${st.fed} eaten`);

  // ---- reload ----
  let reloadMain;
  const reloadNotes = [];
  if (st.reloadMode === 'off') {
    reloadMain = `${color.dim}idle${color.reset}`;
  } else if (st.reloadMode === 'rapid') {
    reloadMain = `${color.bold}${st.rapidDone}${color.reset}${color.dim} reloaded${color.reset}`;
    if (st.rapidWaiting) reloadNotes.push(`${color.cyan}working${color.reset}`);
    if (st.rapidFail) reloadNotes.push(`${color.yellow}${st.rapidFail} gave up${color.reset}`);
  } else {
    reloadMain = `${color.dim}${st.refPhase}${color.reset}`;
    if (st.refPaused) reloadNotes.push(`${color.yellow}paused${color.reset}`);
    else if (st.refNextIn) reloadNotes.push(`next in ${Math.ceil(st.refNextIn / 1000)}s`);
  }

  // ---- gather / water ----
  const gNotes = [];
  const nodeTotal = Object.values(st.gatherCounts || {}).reduce((a, b) => a + b, 0);
  if (nodeTotal) gNotes.push(nodeTotal + ' nodes');
  if (st.gatherPicked) gNotes.push(st.gatherPicked + ' picked');
  if (st.gatherChopped) gNotes.push(st.gatherChopped + ' chopped');
  if (st.gatherHarvested) gNotes.push(st.gatherHarvested + ' harvested');
  if (st.gatherFailed) gNotes.push(st.gatherFailed + ' failed');
  if (st.gatherLearn && st.gatherLearn.category) gNotes.push('learning ' + st.gatherLearn.category);
  else if (st.gatherError) gNotes.push(st.gatherError);
  const gatherMain = st.gatherEnabled ? 'working' : (st.gatherLearned.length ? st.gatherLearned.length + ' learned' : 'no actions yet');

  const wNotes = [];
  if (st.waterCandidates) wNotes.push(st.waterCandidates + ' dry flowers');
  if (st.waterWatered) wNotes.push(st.waterWatered + ' watered');
  if (st.waterFailed) wNotes.push(st.waterFailed + ' failed');
  if (!st.waterLearned) wNotes.push('water one flower by hand to learn');
  else if (st.waterError) wNotes.push(st.waterError);
  const waterMain = st.waterLearned ? 'learned' : 'not learned';

  const lines = [
    header,
    rule,
    panelRow('capture', st.capEnabled, capMain, capNotes),
    panelRow('cook', st.cookEnabled, cookMain, cookNotes),
    panelRow('eat', st.eatEnabled, eatMain, eatNotes),
    panelRow('reload', st.reloadMode !== 'off', reloadMain, reloadNotes),
    panelRow('gather', st.gatherEnabled, gatherMain, gNotes),
    panelRow('water', st.waterEnabled, waterMain, wNotes),
  ];
  if (!st.keyReady) {
    lines.splice(2, 0, `  ${color.yellow}waiting for game login / session key - keep mheiris running, then launch the game${color.reset}`);
  } else if (st.sceneId === null || st.sceneId === undefined) {
    lines.splice(2, 0, `  ${color.yellow}connected, waiting for scene data - enter the planet${color.reset}`);
  }
  return lines;
}

function renderPanel(force = false) {
  if (!relay || !relay.decoder) return;
  const st = readStatus();
  if (!st) return;
  const lines = buildPanel(st);
  const key = stripAnsi(lines.join('\n'));
  if (!force && key === lastRendered) return;
  lastRendered = key;
  drawBlock(lines);
}

// Decoder events (captures, cooks, eat, sync) become the log stream.
function pumpEvents() {
  if (!relay || !relay.decoder) return;
  let events = [];
  try { events = relay.decoder.events || []; } catch { return; }
  const fresh = [];
  for (const e of events) {
    const stampMs = new Date(e.at).getTime();
    if (stampMs > seenEventStamp) fresh.push(e);
  }
  if (!fresh.length) return;
  seenEventStamp = Math.max(seenEventStamp, ...fresh.map((e) => new Date(e.at).getTime()));
  // Build every line first, then print them in ONE write. Printing them one at a
  // time erased and repainted the panel between each line, which left torn
  // frames on screen.
  const rows = [];
  for (const e of fresh.slice(-6)) {
    const time = new Date(e.at).toTimeString().slice(0, 8);
    const kind = String(e.type || '').toLowerCase();
    const style = kind === 'capture' || kind === 'attack' ? { mark: '+', tint: color.green }
      : kind === 'cook' ? { mark: '*', tint: color.cyan }
        : kind === 'eat' ? { mark: 'o', tint: color.yellow }
          : kind === 'sync' || kind === 'refresh' ? { mark: '~', tint: color.dim }
            : kind === 'defaults' ? { mark: '=', tint: color.cyan }
              : { mark: '.', tint: color.dim };
    rows.push(`${color.dim}${time}${color.reset} ${style.tint}${style.mark}${color.reset} ${e.message}`);
  }
  if (rows.length) printAbove(rows.join('\n'));
}

function startStatusLoop() {
  statusTimer = setInterval(() => {
    if (!relay || !relay.decoder) return;
    if (tty) {
      pumpEvents();
      renderPanel();
      return;
    }
    // Piped output: one readable line per real change. The uptime is left out
    // of the comparison, otherwise an idle run would print every second.
    const st = readStatus();
    if (!st) return;
    const focus = (st.dishes || []).find((d) => d.catchOfTheDay) || (st.dishes || [])[0];
    const parts = [
      `scene ${st.sceneId ?? '-'}`,
      `creatures ${st.creatures}`,
      `bag ${st.bag}`,
      `cap ${st.capEnabled ? 'on' : 'off'} ${st.captured}${st.failed ? '/' + st.failed + ' miss' : ''}${st.rateLimited ? ' limit ' + st.rateLimited : ''}${st.stale ? ' STALE' : ''}`,
    ];
    if (st.cookEnabled && focus) {
      const p = focus.portions === null || focus.portions === undefined ? '?' : focus.portions;
      parts.push(`cook ${focus.meal || focus.name} ${p}/${st.reserve}`);
    } else {
      parts.push(`cook ${st.cookEnabled ? 'no recipe' : 'off'}`);
    }
    if (st.eatEnabled) parts.push(`eat ${st.stamina ?? '?'}/${st.staminaLimit || '?'} ${st.foods ? st.foods + ' food' : ''}`.trim());
    else parts.push('eat off');
    if (st.rapidEnabled) parts.push(`reload ${st.rapidDone}${st.rapidFail ? ' (' + st.rapidFail + ' failed)' : ''}`);
    else parts.push(`reload ${st.refEnabled ? st.refPhase : 'off'}`);
    if (!st.keyReady) parts.unshift('waiting for game login');
    const text = parts.join(' | ');
    if (text === lastRendered) return;
    lastRendered = text;
    process.stdout.write(stamp() + ' ' + text + '\n');
  }, 1000);
  statusTimer.unref?.();
}

// ---- commands ---------------------------------------------------------------
function printState() {
  if (!relay || !relay.decoder) {
    log('decoder not ready yet', 'warn');
    return;
  }
  const st = readStatus();
  if (!st) {
    log('decoder not ready yet', 'warn');
    return;
  }
  const cook = relay.decoder.autoCookState || {};
  const rapid = relay.decoder.rapidSyncState || {};
  const ref = relay.decoder.autoRefreshState || {};
  const cap = relay.decoder.autoCaptureState || {};
  const eat = relay.decoder.autoEatState || {};

  const dishLines = (cook.dishes || []).map((d) => {
    const stock = d.portions === null || d.portions === undefined ? '?' : d.portions;
    const low = typeof stock === 'number' && stock <= (cook.reserve ?? 1);
    const cod = d.catchOfTheDay ? `${color.cyan} [catch of the day]${color.reset}` : '';
    return `    ${String(d.recipeId).padEnd(9)}${low ? color.yellow : ''}${d.meal || d.name}${color.reset}`
      + `  ${color.dim}${stock}/${cook.reserve ?? 1}${color.reset}${cod}`;
  });

  const detail = [
    '',
    `  ${color.bold}detail${color.reset}`,
    `    ${color.dim}capture${color.reset}    template=${cap.templateSeeded ? 'generic' : 'learned'}  governor=${cap.governorMs}ms  depth=${cap.depth}`,
    `    ${color.dim}eat${color.reset}        eatAt=${eat.threshold ?? '-'} (${eat.thresholdPct ?? 15}%)  foodInBag=${eat.knownFoods}  fed=${eat.fed}`,
    `    ${color.dim}cook${color.reset}       reserve=${cook.reserve}  completed=${cook.completed}  failed=${cook.failures ?? 0}`,
    `    ${color.dim}reload${color.reset}     rapid=${rapid.enabled ? rapid.completed + ' reloads' : 'off'}  refresh=${ref.enabled ? ref.phase : 'off'}`,
    ...(dishLines.length ? ['', `  ${color.bold}dishes${color.reset}`, ...dishLines] : []),
    '',
  ];
  printAbove(detail.join('\n'));
  renderPanel(true);
}

const COMMANDS = {
  help() {
    const groups = [
      ['watch', [
        ['status', 'detailed state (this panel + history)'],
        ['log on|off', 'print every decoder event as it happens'],
      ]],
      ['capture', [
        ['cap on|off', 'catch creatures as they spawn'],
        ['cap gap <ms>', 'gap between catches (500ms minimum, enforced)'],
      ]],
      ['cook', [
        ['cook on|off', 'keep dishes stocked automatically'],
        ['cook reserve <n>', 'keep n portions of each dish'],
        ['cook now', 'cook one batch of Catch of the Day immediately'],
        ['cook list', 'show learned recipes, portions and ingredients'],
      ]],
      ['eat', [
        ['eat on|off', 'eat automatically'],
        ['eat <pct>', 'eat when stamina drops below this %'],
      ]],
      ['scene', [
        ['resync on|off', 'reload an empty scene to trigger spawns'],
        ['resync now', 'reload the scene once'],
        ['travel', 'list fast travel points'],
        ['travel name <id> <name>', 'rename a fast travel point'],
        ['travel del <id>', 'delete a fast travel point'],
        ['go <id>', 'fast travel to a point'],
      ]],
      ['gather', [
        ['gather on|off', 'auto pick up drops / chop trees / harvest plants'],
        ['gather learn <cat>', 'learn one action by hand (drop/shell/plant/tree/mineral/chest/water)'],
        ['gather cancel', 'cancel armed learn'],
        ['gather status', 'node counts, learned actions and progress'],
      ]],
      ['water', [
        ['water on|off', 'water dry flowers automatically (after learning)'],
        ['water learn', 'learn the watering action by hand'],
        ['water status', 'dry flowers in range and watering progress'],
      ]],
      ['radar', [
        ['radar [radius]', 'list nearby creatures by distance (default 60m)'],
        ['get <guid>', 'send one manual capture request (500ms cooldown)'],
      ]],
      ['automation', [
        ['auto on|off', 'master switch for auto capture/eat/cook/gather/water (all OFF by default)'],
        ['auto status', 'show which automation switches are on'],
      ]],
      ['standard', [
        ['defaults', 'explicitly enable the standard loop (capture + eat + cook + rapid reload)'],
        ['reload rapid|refresh|off', 'which mechanism reloads the scene'],
      ]],
      ['other', [
        ['quit', 'stop everything'],
      ]],
    ];
    const out = ['', `  ${color.bold}mheiris commands${color.reset}`];
    for (const [title, rows] of groups) {
      out.push('', `  ${color.cyan}${title}${color.reset}`);
      for (const [cmd, desc] of rows) {
        out.push(`    ${color.bold}${cmd}${color.reset}${' '.repeat(Math.max(2, 26 - cmd.length))}${color.dim}${desc}${color.reset}`);
      }
    }
    out.push('');
    printAbove(out.join('\n'));
    redrawPrompt();
  },
  status: printState,
  st: printState,
  quit() { shutdown(0); },
  exit() { shutdown(0); },
  cap(arg) {
    if (!relay.decoder) return;
    const a = (arg || '').trim();
    if (a.startsWith('gap')) {
      const ms = Number(a.split(/\s+/)[1]);
      if (!Number.isFinite(ms)) { log('usage: cap gap <ms>', 'warn'); return; }
      relay.decoder.setAutoCapture({ intervalMs: ms });
      log(`capture gap -> ${relay.decoder.autoCaptureState.intervalMs}ms`, 'ok');
      return;
    }
    const enabled = a !== 'off';
    relay.decoder.setAutoCapture({ enabled });
    log(`auto capture ${enabled ? 'on' : 'off'}`, 'ok');
  },
  capture(arg) { COMMANDS.cap(arg); },
  eat(arg) {
    if (!relay.decoder) return;
    if (/^\d+$/.test(arg || '')) {
      relay.decoder.setAutoEat({ thresholdPct: Number(arg) });
      log(`auto eat threshold -> ${relay.decoder.autoEatState.thresholdPct}%`, 'ok');
      return;
    }
    const enabled = arg !== 'off';
    relay.decoder.setAutoEat({ enabled });
    log(`auto eat ${enabled ? 'on' : 'off'}`, 'ok');
  },
  cook(arg) {
    if (!relay.decoder) return;
    const a = (arg || '').trim();

    if (a === 'now') {
      const r = relay.decoder.cookNow ? relay.decoder.cookNow() : { ok: false, error: 'not supported' };
      if (!r || r.ok === false) {
        log(`could not cook: ${(r && r.error) || 'unknown error'}`, 'err');
        return;
      }
      log(`cooking ${r.meal || r.dish} (${r.portions} portion(s))`, 'ok');
      return;
    }

    if (a === 'list' || a === 'ls') {
      const c = relay.decoder.autoCookState || {};
      const dishes = c.dishes || [];
      if (!dishes.length) {
        printAbove(`  ${color.dim}no recipes learned yet - cook one dish by hand once${color.reset}`);
        return;
      }
      const lines = ['', `  ${color.bold}learned recipes${color.reset}  ${color.dim}reserve ${c.reserve}${color.reset}`];
      for (const d of dishes) {
        const stock = d.portions === null || d.portions === undefined ? '?' : d.portions;
        const low = typeof stock === 'number' && stock <= c.reserve;
        const mark = d.catchOfTheDay ? `${color.cyan} [catch of the day]${color.reset}` : '';
        const where = d.inScene ? '' : ` ${color.yellow}(other scene)${color.reset}`;
        lines.push(`    ${color.bold}${String(d.recipeId).padEnd(9)}${color.reset}`
          + `${low ? color.yellow : ''}${(d.meal || d.name)}${color.reset}`
          + `  ${color.dim}${stock} in bag${color.reset}${mark}${where}`);
      }
      printAbove(lines.join('\n'));
      return;
    }

    if (a.startsWith('reserve')) {
      const n = Number(a.split(/\s+/)[1]);
      if (!Number.isFinite(n)) { log('usage: cook reserve <n>', 'warn'); return; }
      relay.decoder.setAutoCook({ reserve: n });
      log(`keep ${relay.decoder.autoCookState.reserve} portion(s) of each dish`, 'ok');
      return;
    }

    const enabled = a !== 'off';
    relay.decoder.setAutoCook({ enabled });
    log(`auto cook ${enabled ? 'on' : 'off'}`, 'ok');
  },
  resync(arg) {
    if (!relay.decoder) return;
    if (arg === 'now') {
      relay.decoder.refreshSceneNow({});
      log('scene resync requested', 'ok');
      return;
    }
    const enabled = arg !== 'off';
    relay.decoder.setAutoRefresh({ enabled });
    log(`auto resync ${enabled ? 'on' : 'off'}`, 'ok');
  },
  refresh(arg) { COMMANDS.resync(arg); },
  travel(arg) {
    if (!relay.decoder) return;
    const a = (arg || '').trim();
    const parts = a.split(/\s+/);
    if (parts[0] === 'name') {
      const id = Number(parts[1]);
      const label = parts.slice(2).join(' ').trim();
      if (!Number.isFinite(id) || !label) { log('usage: travel name <id> <label>', 'warn'); return; }
      const r = relay.decoder.setFastTravelLabel(id, label);
      log(r ? `travel point ${id} renamed to "${r.label}"` : `unknown fast-travel point ${id}`, r ? 'ok' : 'err');
      return;
    }
    if (parts[0] === 'del' || parts[0] === 'delete') {
      const id = Number(parts[1]);
      if (!Number.isFinite(id)) { log('usage: travel del <id>', 'warn'); return; }
      const r = relay.decoder.deleteFastTravelPoint(id);
      const ok = !!(r && r.ok !== false);
      log(ok ? `deleted travel point ${id}` : `delete failed: ${(r && r.error) || 'unknown error'}`, ok ? 'ok' : 'err');
      return;
    }
    const ft = relay.decoder?.fastTravelState || { points: [] };
    clearStatus();
    if (!ft.points.length) process.stdout.write('  no fast travel points yet\n');
    for (const p of ft.points) {
      const label = p.label || p.name || `point ${p.pointId}`;
      const scene = p.sceneId ? ` ${color.dim}-> scene ${p.sceneId}${color.reset}` : '';
      const used = p.count ? ` ${color.dim}x${p.count}${color.reset}` : '';
      process.stdout.write(`  ${color.bold}${String(p.pointId).padEnd(8)}${color.reset} ${label}${scene}${used}\n`);
    }
    redrawPrompt();
  },
  gather(arg) {
    if (!relay.decoder) return;
    const a = (arg || '').trim().toLowerCase();
    const [sub, ...rest] = a.split(/\s+/);
    if (!sub || sub === 'status') {
      const g = relay.decoder.autoGatherState || {};
      clearStatus();
      const lines = ['', `  ${color.bold}auto gather${color.reset}  ${onOff(g.enabled)}  range ${g.rangeM}m  nodes ${JSON.stringify(g.nodeCounts || {})}`];
      lines.push(`    learned: ${(g.learnedCategories || []).join(', ') || 'none'}  picked ${g.picked || 0}  chopped ${g.chopped || 0}  harvested ${g.harvested || 0}  failed ${g.failed || 0}`);
      if (g.learn && g.learn.category) lines.push(`    learning: ${g.learn.category}`);
      if (g.lastError) lines.push(`    ${color.yellow}${g.lastError}${color.reset}`);
      lines.push(`    ${color.dim}usage: gather on|off | gather learn drop|shell|plant|tree|mineral|chest|water | gather cancel | gather status${color.reset}`);
      printAbove(lines.join('\n'));
      redrawPrompt();
      return;
    }
    if (sub === 'on' || sub === 'off') {
      const r = relay.decoder.setAutoGather({ enabled: sub === 'on' });
      log(`auto gather ${r.enabled ? 'on' : 'off'}`, 'ok');
      return;
    }
    if (sub === 'learn') {
      const cat = rest[0] || '';
      const r = relay.decoder.startGatherLearn(cat);
      if (!r || r.ok === false) { log(`gather learn: ${(r && r.error) || 'usage: gather learn <category>'}`, 'err'); return; }
      log(`gather learn armed for "${cat}" - do one manual ${cat} action now`, 'ok');
      return;
    }
    if (sub === 'cancel') {
      relay.decoder.cancelGatherLearn();
      log('gather learn cancelled', 'ok');
      return;
    }
    log('usage: gather on|off|learn <category>|cancel|status', 'warn');
  },
  water(arg) {
    if (!relay.decoder) return;
    const a = (arg || '').trim().toLowerCase();
    if (!a || a === 'status') {
      const w = relay.decoder.autoWaterState || {};
      clearStatus();
      const lines = ['', `  ${color.bold}auto water${color.reset}  ${onOff(w.enabled)}  learned ${w.learned ? 'yes' : 'no'}  range ${w.rangeM}m  batch ${w.batch}`];
      lines.push(`    dry flowers in range: ${w.candidates || 0}  watered ${w.watered || 0}  failed ${w.failed || 0}`);
      if (w.lastError) lines.push(`    ${color.yellow}${w.lastError}${color.reset}`);
      lines.push(`    ${color.dim}usage: water on|off | water learn (then water one flower by hand) | water status${color.reset}`);
      printAbove(lines.join('\n'));
      redrawPrompt();
      return;
    }
    if (a === 'on' || a === 'off') {
      const r = relay.decoder.setAutoWater({ enabled: a === 'on' });
      log(`auto water ${r.enabled ? 'on' : 'off'}${r.enabled && !r.learned ? ' (learn first: water learn)' : ''}`, 'ok');
      return;
    }
    if (a === 'learn') {
      const r = relay.decoder.startGatherLearn('water');
      if (!r || r.ok === false) { log('water learn failed', 'err'); return; }
      log('water learn armed - water one flower by hand now', 'ok');
      return;
    }
    log('usage: water on|off|learn|status', 'warn');
  },
  radar(arg) {
    if (!relay.decoder) return;
    const radius = Number(arg);
    const limit = Number.isFinite(radius) && radius > 0 ? radius : 60;
    const r = relay.decoder.getRadar({ radius: limit });
    const p = r.player;
    const pts = (r.points || []).map((pt) => ({ ...pt, dist: p ? Math.hypot(pt.x - p.x, pt.z - p.z) : null }))
      .filter((pt) => pt.creature || pt.dist === null || pt.dist <= limit)
      .sort((a, b) => (a.dist ?? 1e9) - (b.dist ?? 1e9));
    clearStatus();
    const lines = ['', `  ${color.bold}radar${color.reset}  player ${p ? `(${p.x.toFixed(1)}, ${p.z.toFixed(1)})` : 'unknown'}  points ${pts.length}`];
    for (const pt of pts.slice(0, 20)) {
      const label = pt.nameZh || pt.displayName || pt.name || ('#' + (pt.configId ?? pt.id));
      const dist = pt.dist === null ? '?' : pt.dist.toFixed(1) + 'm';
      const rarity = pt.speciesRarity ? ` [${pt.speciesRarity}]` : '';
      const star = pt.sizeStar ? ' ' + '★'.repeat(pt.sizeStar) : '';
      lines.push(`    ${String(dist).padEnd(8)} ${label}${rarity}${star} ${color.dim}cfg=${pt.configId ?? '-'} guid=${pt.id} (${pt.x.toFixed(1)}, ${pt.z.toFixed(1)})${color.reset}`);
    }
    if (!pts.length) lines.push(`    ${color.dim}no creatures with coordinates in range${color.reset}`);
    printAbove(lines.join('\n'));
    redrawPrompt();
  },
  get(arg) {
    if (!relay.decoder) return;
    const guid = (arg || '').trim();
    if (!guid) { log('usage: get <creature guid> (see radar)', 'warn'); return; }
    const r = relay.decoder.captureOnce(guid);
    if (!r || r.ok === false) { log(`get failed: ${(r && r.error) || 'unknown error'}`, 'err'); return; }
    log(`capture requested for ${r.nameZh || r.name || r.guid} (cfg ${r.configId}, rpc ${r.rpcId})`, 'ok');
  },
  go(arg) {
    if (!relay.decoder) return;
    const id = Number(arg);
    if (!Number.isFinite(id)) { log('usage: go <point id>', 'warn'); return; }
    const r = relay.decoder.fastTravelTo(id);
    log(r && r.ok === false ? `fast travel failed: ${r.error}` : `travelling to point ${id}`, r && r.ok === false ? 'err' : 'ok');
  },
  auto(arg) {
    if (!relay.decoder) return;
    const a = (arg || '').trim().toLowerCase();
    if (a === 'on' || a === 'off') {
      const s = relay.decoder.setAutoMaster(a === 'on');
      log('automation master ' + (s.enabled ? 'ON' : 'OFF') + ' (capture ' + (s.capture ? 'on' : 'off') + ', eat ' + (s.eat ? 'on' : 'off') + ', cook ' + (s.cook ? 'on' : 'off') + ', gather ' + (s.gather ? 'on' : 'off') + ', water ' + (s.water ? 'on' : 'off') + ', reload ' + (s.reload ? 'on' : 'off') + ')', 'ok');
      if (s.enabled && relay.decoder.snapshot && !relay.decoder.snapshot().keyReady) {
        log('waiting for game login / session key - keep mheiris running, then launch the game and enter the planet', 'warn');
      }
      return;
    }
    const s = relay.decoder.autoMasterState;
    clearStatus();
    printAbove('  automation master: ' + (s.enabled ? 'ON' : 'OFF') + '  capture=' + (s.capture ? 'on' : 'off') + ' eat=' + (s.eat ? 'on' : 'off') + ' cook=' + (s.cook ? 'on' : 'off') + ' gather=' + (s.gather ? 'on' : 'off') + ' water=' + (s.water ? 'on' : 'off') + ' reload=' + (s.reload ? 'on' : 'off') + '\n  ' + color.dim + 'automation starts OFF every launch; use "auto on" or the web radar master switch' + color.reset);
    redrawPrompt();
  },
  defaults() {
    if (!relay.decoder || !relay.decoder.applyDefaultLoop) { log('not supported', 'warn'); return; }
    const d = relay.decoder.applyDefaultLoop();
    log(`standard loop restored: capture ${d.captureEnabled ? 'on' : 'off'} | eat ${d.eatThresholdPct}% | cook keep ${d.cookReserve} | reload ${d.reloadMode}`, 'ok');
  },
  reload(arg) {
    if (!relay.decoder) return;
    const mode = (arg || '').trim().toLowerCase();
    if (!['rapid', 'refresh', 'off'].includes(mode)) {
      log('usage: reload rapid|refresh|off', 'warn');
      return;
    }
    const r = relay.decoder.setReloadMode ? relay.decoder.setReloadMode(mode) : null;
    if (!r) { log('not supported', 'warn'); return; }
    log(`scene reload mode -> ${r.mode}`, 'ok');
  },
  log(arg) {
    if (!relay.decoder) return;
    const enabled = (arg || '').trim() !== 'off';
    relay.decoder.setDebug({ enabled, tracePackets: false });
    log(`event log ${enabled ? 'on' : 'off'}`, 'ok');
  },
  dump(arg) { COMMANDS.log(arg); },
};

function handleCommand(line) {
  const text = line.trim();
  if (!text) return;
  const [cmd, ...rest] = text.split(/\s+/);
  const fn = COMMANDS[cmd.toLowerCase()];
  if (!fn) { log(`unknown command "${cmd}" (type help)`, 'warn'); return; }
  try {
    const rawArg = rest.join(' ').trim();
    const isTravel = cmd.toLowerCase() === 'travel';
    fn(rawArg === '' ? undefined : (isTravel ? rawArg : rawArg.toLowerCase()));
  } catch (error) {
    log(`${cmd}: ${error.message}`, 'err');
  }
}

function startPrompt() {
  // readline fires 'close' the moment stdin hits EOF. A window launched with a
  // closed or redirected stdin therefore printed "ready" and exited instantly -
  // which is exactly the "didn't work" symptom. Only an explicit command may
  // stop the tool now; a bare EOF leaves it running as a status monitor.
  promptRl = readline.createInterface({ input: process.stdin, output: process.stdout });
  if (tty) {
    promptRl.setPrompt(`${color.cyan}>${color.reset} `);
    promptRl.prompt();
  }
  promptRl.on('line', (line) => { handleCommand(line); redrawPrompt(); });
  promptRl.on('close', () => {
    promptRl = null;
    if (shuttingDown) return;
    // 'quit' / 'exit' already called shutdown; reaching here means stdin ended
    // without one, so keep the relay (and capture) alive.
    log('console input closed - still running (Ctrl+C to stop)', 'warn');
  });
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (statusTimer) clearInterval(statusTimer);
  clearStatus();
  try { promptRl?.close(); } catch { /* ignore */ }
  if (process.stdout.isTTY) process.stdout.write('\n');
  for (const fn of [() => proxy?.stop(), () => webRadar?.stop?.(), () => relay?.decoder?.flush?.(), () => relay?.stop()]) {
    try { fn(); } catch { /* ignore */ }
  }
  log('stopped', 'ok');
  process.exit(code);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (process.env.PP_LOG) attachLogFile(path.resolve(process.env.PP_LOG));
  if (args.help) { console.log(HELP); return; }

  if (args.redactSupport) {
    const { redactReportFile } = await import(pathToFileURL(path.join(HEREDIR, 'server', 'src', 'redact.js')).href);
    const res = redactReportFile(args.redactSupport, args.redactOut || args.redactSupport);
    console.log('redacted support report -> ' + res.out + ' (redactions: ' + res.totalHits + ')' + (res.totalHits ? ' ' + JSON.stringify(res.hits) : ''));
    return;
  }

  if (args.replay) {
    const { replayDump, formatReplaySummary } = await import(pathToFileURL(path.join(HEREDIR, 'server', 'src', 'replay.js')).href);
    const result = await replayDump({
      file: args.replay,
      keyFile: args.keyFile || undefined,
      verbose: args.verbose,
      log: (line) => { if (args.verbose) console.log(line); },
    });
    console.log(formatReplaySummary(result));
    process.exitCode = 0;
    return;
  }

  if (!args.token) {
    const cfg = loadConfig();
    cfg.token = crypto.randomUUID().replace(/-/g, '');
    try { fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2)); } catch { /* ignore */ }
    args.token = cfg.token;
    log('generated a new tunnel token in client-config.json', 'ok');
  }
  if (!(args.udpPort >= 40000 && args.udpPort <= 40099)) {
    log(`udp port ${args.udpPort} is outside 40000-40099; the proxy would capture its own packets`, 'err');
    process.exitCode = 1;
    return;
  }

  process.stdout.write('\n');
  process.stdout.write(`  ${color.bold}mheiris${color.reset} ${color.dim}Petit Planet companion - local only${color.reset}\n`);
  process.stdout.write(`  ${color.dim}${os.platform()} - node ${process.version} - ${HEREDIR}${color.reset}\n`);
  process.stdout.write('\n');

  const { createRelay } = await import(pathToFileURL(path.join(HEREDIR, 'server', 'src', 'relay.js')).href);
  relay = createRelay({
    host: '127.0.0.1',
    port: args.port,
    token: args.token,
    plain: true,
    udpBindPort: args.udpPort,
    dump: args.dump,
    verbose: args.verbose,
    flowIdleMs: 120000,
    stateFile: process.env.PP_STATE_FILE || STATE_PATH,
    config: CONFIG_PATH,
  });
  const relayInfo = await relay.start();
  log(`relay listening on 127.0.0.1:${args.port} (egress udp ${relayInfo.udpEgressPort ?? args.udpPort})`, 'ok');

  if (args.web) {
    try {
      const { createWebRadar } = await import(pathToFileURL(path.join(HEREDIR, 'server', 'src', 'web-radar.js')).href);
      webRadar = createWebRadar({ relay, port: args.webPort, host: '127.0.0.1' });
      const webInfo = await webRadar.start();
      log(`web radar: ${webInfo.url}`, 'ok');
      log('the web radar URL contains its access token - keep it local, do not share it', 'warn');
      if (args.open && process.stdout.isTTY) {
        try {
          const { spawn } = await import('node:child_process');
          if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', webInfo.url], { stdio: 'ignore', windowsHide: true, detached: true }).unref();
          else if (process.platform === 'darwin') spawn('open', [webInfo.url], { stdio: 'ignore', detached: true }).unref();
          else spawn('xdg-open', [webInfo.url], { stdio: 'ignore', detached: true }).unref();
        } catch { /* opening the browser is best-effort */ }
      }
    } catch (error) {
      log(`web radar failed to start: ${error.message}`, 'err');
    }
  }

  if (args.relayOnly) {
    log('relay-only mode: no game capture (drop --relay-only to capture the game)', 'warn');
  } else {
    const { runProxy } = await import(pathToFileURL(path.join(HEREDIR, 'client', 'local-proxy.js')).href);
    proxy = await runProxy({
      server: '127.0.0.1',
      port: args.port,
      token: args.token,
      processNames: [args.game],
      bootstrapPorts: [5341],
      plain: true,
      helper: path.join(HEREDIR, 'client', 'helpers', 'windivert', 'windivert-pipe.exe'),
      remoteStatusMs: 5000,
      quietStatus: true,
      keyRvas: loadConfig().keyRvas || null,
    });
    log(`capturing game process "${args.game}" (needs admin)`, 'ok');
  }

  // The decoder restores its own saved state on load (state-cache.json), so
  // there is nothing to re-apply here - and re-applying it would overwrite a
  // command the user typed in the first second.

  startStatusLoop();
  log('ready - type help for commands, Ctrl+C to stop', 'ok');
  if (args.prompt) startPrompt();
  else process.stdout.write('\n');

  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
  process.on('uncaughtException', (error) => {
    log(`uncaught: ${error.message}`, 'err');
    shutdown(1);
  });
  process.on('unhandledRejection', (error) => log(`unhandled: ${error && error.message ? error.message : error}`, 'err'));
}

main().catch((error) => {
  process.stdout.write('\n');
  log(error.message, 'err');
  process.stdout.write('\n');
  // Tear the relay/proxy down; leaving them up would hold the ports and make
  // the next start fail with EADDRINUSE for no visible reason.
  shutdown(1);
});
