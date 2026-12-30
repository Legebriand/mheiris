// Local-only web radar backend for mheiris.
//
// Security model:
//   - listens on 127.0.0.1 only (never 0.0.0.0)
//   - a random bearer token is printed in the URL hash (#t=...) and required
//     for every /api/* request
//   - Host header must be 127.0.0.1 / localhost with our own port (no DNS rebinding)
//   - POST requires application/json (<= 64KB) and a same-origin Origin header
//   - no CORS headers are ever sent; CSP forbids external scripts/styles
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HEREDIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HEREDIR, '..', 'web');
const MAX_BODY = 64 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

function baseHeaders(res) {
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cache-Control', 'no-store');
}

function sendJson(res, status, obj) {
  const text = JSON.stringify(obj);
  baseHeaders(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const len = Number(req.headers['content-length']);
    if (Number.isFinite(len) && len > MAX_BODY) {
      const err = new Error('request body too large');
      err.status = 413;
      req.resume();
      reject(err);
      return;
    }
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        const err = new Error('request body too large');
        err.status = 413;
        req.destroy();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        const err = new Error('invalid JSON body');
        err.status = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function buildState(decoder) {
  if (!decoder) return { ok: true, ready: false, now: Date.now() };
  const snap = (() => { try { return decoder.snapshot() || {}; } catch { return {}; } })();
  const creatures = (() => { try { return decoder.getCreatures() || []; } catch { return []; } })();
  const player = (() => { try { const r = decoder.getRadar({ radius: 1 }); return r.player || null; } catch { return null; } })();
  const captureLog = (() => { try { return decoder.getCaptureLog ? decoder.getCaptureLog().slice(-120) : []; } catch { return []; } })();
  const events = (() => { try { return (decoder.events || []).slice(-40); } catch { return []; } })();
  return {
    ok: true,
    ready: true,
    now: Date.now(),
    snapshot: {
      sceneId: snap.sceneId ?? null,
      creatures: snap.creatures ?? creatures.length,
      gameFrames: snap.gameFrames ?? 0,
      keyReady: snap.keyReady === true,
      phase2Ready: snap.phase2Ready === true,
      keyFailures: snap.keyFailures ?? 0,
      opaqueSync: snap.opaqueSync ?? 0,
      decodeErrors: snap.decodeErrors ?? 0,
      commands: snap.commands || {},
    },
    player,
    playerState: (() => { try { return decoder.playerState || null; } catch { return null; } })(),
    creatures,
    autoMaster: (() => { try { return decoder.autoMasterState || null; } catch { return null; } })(),
    autoCapture: (() => { try { return decoder.autoCaptureState || null; } catch { return null; } })(),
    autoEat: (() => { try { return decoder.autoEatState || null; } catch { return null; } })(),
    autoGather: (() => { try { return decoder.autoGatherState || null; } catch { return null; } })(),
    autoWater: (() => { try { return decoder.autoWaterState || null; } catch { return null; } })(),
    fastTravel: (() => { try { return decoder.fastTravelState || { points: [] }; } catch { return { points: [] }; } })(),
    prismaticRules: (() => { try { return decoder.getPrismaticRulesState ? decoder.getPrismaticRulesState() : null; } catch { return null; } })(),
    captureLog,
    events,
  };
}

function applyAction(decoder, body) {
  if (!decoder) return { ok: false, error: 'decoder not ready' };
  const action = String(body.action || '');
  if (action === 'auto-master') {
    const s = decoder.setAutoMaster(body.enabled === true);
    return { ok: true, state: s };
  }
  if (action === 'capture') {
    const r = decoder.captureOnce(String(body.guid || ''));
    return { ok: r.ok !== false, ...r };
  }
  if (action === 'capture-set') {
    const opts = {};
    if (typeof body.enabled === 'boolean') opts.enabled = body.enabled;
    if (body.intervalMs !== undefined) opts.intervalMs = Number(body.intervalMs);
    if (typeof body.skipPrismatic === 'boolean') opts.skipPrismatic = body.skipPrismatic;
    if (body.unknownPrismaticPolicy === 'catch' || body.unknownPrismaticPolicy === 'skip') opts.unknownPrismaticPolicy = body.unknownPrismaticPolicy;
    if (typeof body.skipSpecialShadow === 'boolean') opts.skipSpecialShadow = body.skipSpecialShadow;
    return { ok: true, state: decoder.setAutoCapture(opts) };
  }
  if (action === 'eat-set') {
    const opts = {};
    if (typeof body.enabled === 'boolean') opts.enabled = body.enabled;
    if (body.thresholdPct !== undefined) opts.thresholdPct = Number(body.thresholdPct);
    return { ok: true, state: decoder.setAutoEat(opts) };
  }
  if (action === 'gather-set') {
    const opts = {};
    for (const k of ['enabled', 'drops', 'shells', 'trees', 'plants', 'minerals', 'chests']) {
      if (typeof body[k] === 'boolean') opts[k] = body[k];
    }
    if (body.rangeM !== undefined) opts.rangeM = Number(body.rangeM);
    return { ok: true, state: decoder.setAutoGather(opts) };
  }
  if (action === 'gather-learn') {
    const r = decoder.startGatherLearn(String(body.category || ''));
    return r && r.ok === false ? { ok: false, error: r.error || 'learn failed' } : { ok: true };
  }
  if (action === 'gather-cancel') {
    decoder.cancelGatherLearn();
    return { ok: true };
  }
  if (action === 'water-set') {
    const opts = {};
    if (typeof body.enabled === 'boolean') opts.enabled = body.enabled;
    return { ok: true, state: decoder.setAutoWater(opts) };
  }
  if (action === 'water-learn') {
    const r = decoder.startGatherLearn('water');
    return r && r.ok === false ? { ok: false, error: r.error || 'learn failed' } : { ok: true };
  }
  if (action === 'travel') {
    const r = decoder.fastTravelTo(Number(body.pointId));
    return { ok: r.ok !== false, ...r };
  }
  if (action === 'travel-label') {
    const r = decoder.setFastTravelLabel(Number(body.pointId), String(body.label || ''));
    return r ? { ok: true, point: r } : { ok: false, error: 'unknown fast-travel point' };
  }
  if (action === 'travel-delete') {
    const r = decoder.deleteFastTravelPoint(Number(body.pointId));
    return { ok: r.ok !== false, ...r };
  }
  if (action === 'resync-now') {
    decoder.refreshSceneNow({});
    return { ok: true };
  }
  if (action === 'reload-mode') {
    const r = decoder.setReloadMode ? decoder.setReloadMode(String(body.mode || '')) : null;
    return r ? { ok: true, state: r } : { ok: false, error: 'unsupported mode' };
  }
  return { ok: false, error: 'unknown action: ' + action };
}

export function createWebRadar({ relay, port = 0, host = '127.0.0.1', token } = {}) {
  if (host !== '127.0.0.1' && host !== 'localhost') throw new Error('web radar must bind to 127.0.0.1');
  const authToken = token || crypto.randomBytes(16).toString('hex');
  const tokenBuf = Buffer.from(authToken, 'utf8');
  let server = null;
  let boundPort = null;
  let boundUrl = null;

  const getDecoder = () => (relay && relay.decoder ? relay.decoder : null);
  const allowedHosts = () => {
    const set = new Set();
    if (boundPort) {
      set.add('127.0.0.1:' + boundPort);
      set.add('localhost:' + boundPort);
      if (boundPort === 80) { set.add('127.0.0.1'); set.add('localhost'); }
    }
    return set;
  };
  const isAuthed = (req) => {
    const h = String(req.headers.authorization || '');
    if (!h.startsWith('Bearer ')) return false;
    const got = Buffer.from(h.slice(7).trim(), 'utf8');
    if (got.length !== tokenBuf.length) return false;
    try { return crypto.timingSafeEqual(got, tokenBuf); } catch { return false; }
  };
  const sendFile = (res, rel, type) => {
    const full = path.resolve(WEB_DIR, rel);
    if (!full.startsWith(WEB_DIR + path.sep)) { sendJson(res, 404, { error: 'not found' }); return; }
    fs.readFile(full, (err, data) => {
      if (err) { sendJson(res, 404, { error: 'not found' }); return; }
      baseHeaders(res);
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length });
      res.end(data);
    });
  };
  const serveStatic = (req, res, pathname) => {
    if (pathname === '/' || pathname === '/index.html') { sendFile(res, 'index.html', MIME['.html']); return; }
    if (pathname === '/static/app.js') { sendFile(res, 'app.js', MIME['.js']); return; }
    if (pathname === '/static/style.css') { sendFile(res, 'style.css', MIME['.css']); return; }
    const iconMatch = /^\/static\/icons\/creatures\/(\d+)\.png$/.exec(pathname);
    if (iconMatch) { sendFile(res, path.join('icons', 'creatures', iconMatch[1] + '.png'), MIME['.png']); return; }
    sendJson(res, 404, { error: 'not found' });
  };

  const handler = async (req, res) => {
    try {
      baseHeaders(res);
      const hostHeader = String(req.headers.host || '').toLowerCase();
      if (!allowedHosts().has(hostHeader)) { sendJson(res, 403, { error: 'host not allowed' }); return; }
      const url = new URL(req.url || '/', 'http://127.0.0.1:' + boundPort);
      const pathname = url.pathname;
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (pathname.startsWith('/api/')) {
          if (!isAuthed(req)) { sendJson(res, 401, { error: 'unauthorized' }); return; }
          if (pathname === '/api/state') {
            const body = JSON.stringify(buildState(getDecoder()));
            baseHeaders(res);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
            res.end(req.method === 'HEAD' ? undefined : body);
            return;
          }
          sendJson(res, 404, { error: 'unknown api' });
          return;
        }
        if (pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
        serveStatic(req, res, pathname);
        return;
      }
      if (req.method === 'POST') {
        const origin = req.headers.origin;
        if (origin) {
          const allowed = new Set(['http://127.0.0.1:' + boundPort, 'http://localhost:' + boundPort]);
          if (!allowed.has(String(origin))) { sendJson(res, 403, { error: 'origin not allowed' }); return; }
        }
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        if (!ct.startsWith('application/json')) { sendJson(res, 415, { error: 'application/json required' }); return; }
        if (!pathname.startsWith('/api/')) { sendJson(res, 404, { error: 'not found' }); return; }
        if (!isAuthed(req)) { sendJson(res, 401, { error: 'unauthorized' }); return; }
        if (pathname === '/api/action') {
          const body = await readJsonBody(req);
          if (!body || typeof body !== 'object' || Array.isArray(body)) { sendJson(res, 400, { error: 'JSON object required' }); return; }
          sendJson(res, 200, applyAction(getDecoder(), body));
          return;
        }
        sendJson(res, 404, { error: 'unknown api' });
        return;
      }
      res.setHeader('Allow', 'GET, HEAD, POST');
      sendJson(res, 405, { error: 'method not allowed' });
    } catch (error) {
      const status = Number(error && error.status) || 500;
      if (!res.headersSent) sendJson(res, status, { ok: false, error: (error && error.message) || 'server error' });
      else { try { res.end(); } catch { /* ignore */ } }
    }
  };

  const start = () => new Promise((resolve, reject) => {
    server = http.createServer((req, res) => { handler(req, res); });
    server.once('error', reject);
    server.listen(Number.isInteger(port) ? port : 0, host, () => {
      server.removeListener('error', reject);
      boundPort = server.address().port;
      boundUrl = 'http://127.0.0.1:' + boundPort + '/#t=' + authToken;
      resolve({ port: boundPort, url: boundUrl, token: authToken });
    });
  });

  const stop = () => new Promise((resolve) => {
    if (!server) { resolve(); return; }
    const s = server;
    server = null;
    try { s.close(() => resolve()); } catch { resolve(); }
    try { s.closeAllConnections?.(); } catch { /* ignore */ }
  });

  return {
    start,
    stop,
    get port() { return boundPort; },
    get url() { return boundUrl; },
    get token() { return authToken; },
    handler,
    _applyAction: applyAction,
    _buildState: buildState,
  };
}
