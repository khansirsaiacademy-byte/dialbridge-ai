// Khan Sir's AI Academy — Khan Sir's AI Bridge server.
// Zero npm dependencies: node:http + node:sqlite (Node >= 22.5).
// The Android agent long-polls for jobs (NAT friendly, works behind HTTPS on Coolify).
import http from 'node:http';
import { readFileSync, existsSync, mkdirSync, writeFileSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname, basename } from 'node:path';
import crypto from 'node:crypto';
import { synthesizeEdgeTts, pickVoice, EDGE_VOICES } from './tts.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || '';
const GROQ_API_KEY = process.env.GROQ_API_KEY || '';
const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const GROQ_STT_MODEL = process.env.GROQ_STT_MODEL || 'whisper-large-v3-turbo';
const STT_MAX_BYTES = 8 * 1024 * 1024;
const AI_MODEL = process.env.AI_MODEL || 'openai/gpt-4o-mini';
const AI_PROVIDER = String(process.env.AI_PROVIDER || '').toLowerCase();
const DB_PATH = process.env.DB_PATH || join(ROOT, 'data', 'dialbridge.db');
const UPLOAD_DIR = join(dirname(DB_PATH), 'uploads');
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
mkdirSync(dirname(DB_PATH), { recursive: true });
mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec(`
CREATE TABLE IF NOT EXISTS rooms (
  room_id TEXT PRIMARY KEY, device_token TEXT NOT NULL, device_name TEXT,
  pairing_code TEXT, pairing_expires INTEGER, paired INTEGER DEFAULT 0,
  last_seen INTEGER DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL, type TEXT NOT NULL,
  payload TEXT NOT NULL, status TEXT DEFAULT 'pending', result TEXT DEFAULT '',
  call_id INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT, number TEXT NOT NULL, name TEXT DEFAULT '',
  sim_slot INTEGER DEFAULT 1, status TEXT DEFAULT 'queued', duration_sec INTEGER DEFAULT 0,
  source TEXT DEFAULT 'single', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS queue_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT, number TEXT NOT NULL, name TEXT DEFAULT '',
  sim_slot INTEGER DEFAULT 1, status TEXT DEFAULT 'waiting', call_id INTEGER,
  delay_sec INTEGER DEFAULT 5, ring_timeout_sec INTEGER DEFAULT 35, max_duration_sec INTEGER DEFAULT 180,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sms_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT, number TEXT NOT NULL, message TEXT NOT NULL,
  direction TEXT DEFAULT 'out', status TEXT DEFAULT 'pending', created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS transcripts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, call_id INTEGER, room_id TEXT, speaker TEXT NOT NULL,
  text TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS api_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, key TEXT NOT NULL UNIQUE,
  active INTEGER DEFAULT 1, created_at INTEGER NOT NULL, last_used INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS ivr_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT, call_id INTEGER, number TEXT,
  digit TEXT, label TEXT DEFAULT '', response TEXT DEFAULT '', created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS keypad_responses (
  id INTEGER PRIMARY KEY AUTOINCREMENT, digit TEXT NOT NULL, label TEXT DEFAULT '',
  response TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
);
`);

// ---- additive migrations: never drops or rewrites existing data ----
function ensureColumn(table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}
ensureColumn('rooms', 'battery', 'INTEGER DEFAULT -1');
ensureColumn('rooms', 'network', "TEXT DEFAULT ''");
ensureColumn('rooms', 'sim_count', 'INTEGER DEFAULT 0');
ensureColumn('rooms', 'device_model', "TEXT DEFAULT ''");
ensureColumn('rooms', 'headset', "TEXT DEFAULT ''");
ensureColumn('rooms', 'dialer_role', 'INTEGER DEFAULT 0');
ensureColumn('rooms', 'info_at', 'INTEGER DEFAULT 0');
ensureColumn('calls', 'language', "TEXT DEFAULT 'Auto / Hinglish'");
ensureColumn('calls', 'ai_mode', 'INTEGER DEFAULT 0');
ensureColumn('calls', 'max_duration_sec', 'INTEGER DEFAULT 0');
ensureColumn('calls', 'digits', "TEXT DEFAULT ''");
ensureColumn('calls', 'ring_timeout_sec', 'INTEGER DEFAULT 0');
ensureColumn('queue_items', 'auto_cut_sec', 'INTEGER DEFAULT 35');
ensureColumn('queue_items', 'mode', "TEXT DEFAULT 'calls'");
ensureColumn('queue_items', 'result', "TEXT DEFAULT ''");
ensureColumn('queue_items', 'digits', "TEXT DEFAULT ''");
ensureColumn('sms_log', 'sim_slot', 'INTEGER DEFAULT 1');
ensureColumn('sms_log', 'job_id', 'INTEGER');
ensureColumn('sms_log', 'name', "TEXT DEFAULT ''");
ensureColumn('sms_log', 'batch_id', "TEXT DEFAULT ''");

const now = () => Date.now();
const rid = (n) => crypto.randomBytes(n).toString('hex');
const isAdmin = (req) => !ADMIN_TOKEN || req.headers['x-admin-token'] === ADMIN_TOKEN;
const clampInt = (v, def, min, max) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.round(n)));
};
const str = (v, max = 2000) => String(v ?? '').slice(0, max);
const bool = (v, def = false) => (v === undefined || v === null ? def : !!v);

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req, maxBytes = 1_000_000) {
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > maxBytes) {
        done = true;
        reject(new HttpError(413, 'payload too large'));
        req.destroy();
        return;
      }
      data += c;
    });
    req.on('end', () => {
      if (done) return;
      try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); }
    });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}
// Raw binary body reader for audio uploads (STT). Streams chunks into a Buffer and
// enforces the byte cap before anything reaches memory-heavy work.
function readRawBody(req, maxBytes = STT_MAX_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > maxBytes) {
        done = true;
        reject(new HttpError(413, `payload too large (max ${Math.round(maxBytes / (1024 * 1024))} MB)`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}
const logCall = (id, status) => db.prepare('UPDATE calls SET status=?, updated_at=? WHERE id=?').run(status, now(), id);
const ttsCache = new Map();
const TTS_CACHE_MAX = 60;
async function synthesizeTtsCached({ text, voice = '', language = '', rate = 0 }) {
  const textClean = String(text || '').trim().slice(0, 4000);
  if (!textClean) throw new Error('text required');
  const voiceName = pickVoice(String(voice || ''), String(language || ''));
  const ratePct = clampInt(rate, 0, -40, 60);
  const cacheKey = `${voiceName}|${ratePct}|${textClean}`;
  let audio = ttsCache.get(cacheKey);
  if (!audio) {
    audio = await synthesizeEdgeTts({ text: textClean, voice: voiceName, language, rate: ratePct });
    ttsCache.set(cacheKey, audio);
    if (ttsCache.size > TTS_CACHE_MAX) ttsCache.delete(ttsCache.keys().next().value);
  }
  return { audio, voice: voiceName, rate: ratePct };
}
function addJob(roomId, type, payload, callId = null) {
  const info = db.prepare('INSERT INTO jobs (room_id,type,payload,call_id,created_at,updated_at) VALUES (?,?,?,?,?,?)')
    .run(roomId, type, JSON.stringify(payload), callId, now(), now());
  return Number(info.lastInsertRowid);
}
function roomOnline(room) { return !!room && (now() - (room.last_seen || 0) < 45_000); }

// ---- settings ----
const clone = (v) => JSON.parse(JSON.stringify(v));
const DEFAULT_SETTINGS = {
  ai: {
    voice: 'Hannah Female',
    // Phone Speaker is the safe acoustic default; USB-C/wired only works with a real audio accessory.
    audioRoute: 'Phone Speaker',
    speakerDeviceId: '',
    micDeviceId: '',
    openingGreeting: "[warmly] Namaskar! Main Khan Sir's AI Academy ki AI assistant hoon. Aap kya jaanna chahte hain?",
    persona: "You are a warm, concise, human-like phone assistant calling on behalf of Khan Sir's AI Academy (Khan Sir's AI Bridge). Speak naturally in short 1-2 sentence replies suitable for a live phone call. Never use markdown tables, bullet lists, or code blocks. If the caller speaks Hindi or Hinglish, reply naturally in the same style. Mention courses and admission when asked; if asked about fees, dates or discounts, do not invent numbers — say the team will share the latest details on WhatsApp or call back.",
    latencyPreset: 'balanced',
    sttModel: 'Fish Transcribe 2 Pro',
    ttsModel: 'Edge Neural TTS (free natural — default)',
    language: 'Auto / Hinglish',
    maxDurationSec: 180,
    models: [AI_MODEL, '', ''],
  },
  queue: {
    audioUrl: '',
    audioName: '',
    ready: true,
    simSlot: 2,
    audioRoute: 'Phone Speaker',
    playDelaySec: 1,
    autoCutSec: 35,
    ringTimeoutSec: 30,
    gapSec: 5,
    state: 'running',
  },
  sms: {
    state: 'running',
    delaySec: 4,
    maxBatch: 700,
  },
  ivr: {
    enabled: true,
    greeting: "Namaskar! Khan Sir's AI Academy mein aapka swagat hai. Admission aur courses ke liye 1 dabayein, support ke liye 2, aur DND ke liye 3 dabayein.",
    options: [
      { digit: '1', label: 'Admission / Courses', action: 'sms', response: "Khan Sir's AI Academy admission aur courses ki jankari ke liye hamari team aapse contact karegi." },
      { digit: '2', label: 'Support', action: 'callback', response: 'Aapki support request note kar li gayi hai. Team aapko callback karegi.' },
      { digit: '3', label: 'DND / Not interested', action: 'remove', response: 'Aapko hamari DND list mein add kar diya gaya hai.' },
    ],
  },
  webhookUrl: '',
};

function sanitizeAi(input) {
  const cur = { ...clone(DEFAULT_SETTINGS.ai), ...(input && typeof input === 'object' ? input : {}) };
  const models = Array.isArray(cur.models) ? cur.models : [AI_MODEL, '', ''];
  while (models.length < 3) models.push('');
  return {
    voice: str(cur.voice, 80) || DEFAULT_SETTINGS.ai.voice,
    audioRoute: str(cur.audioRoute, 80) || DEFAULT_SETTINGS.ai.audioRoute,
    speakerDeviceId: str(cur.speakerDeviceId, 300),
    micDeviceId: str(cur.micDeviceId, 300),
    openingGreeting: str(cur.openingGreeting, 4000),
    persona: str(cur.persona, 8000),
    latencyPreset: ['fast', 'balanced', 'relaxed'].includes(cur.latencyPreset) ? cur.latencyPreset : 'balanced',
    sttModel: str(cur.sttModel, 120) || DEFAULT_SETTINGS.ai.sttModel,
    ttsModel: str(cur.ttsModel, 120) || DEFAULT_SETTINGS.ai.ttsModel,
    language: str(cur.language, 60) || DEFAULT_SETTINGS.ai.language,
    maxDurationSec: clampInt(cur.maxDurationSec, 180, 15, 3600),
    models: models.slice(0, 3).map((m) => str(m, 160).trim()),
  };
}
function sanitizeQueue(input) {
  const cur = { ...clone(DEFAULT_SETTINGS.queue), ...(input && typeof input === 'object' ? input : {}) };
  return {
    audioUrl: /^\/media\/[A-Za-z0-9._-]+$/.test(String(cur.audioUrl || '')) ? String(cur.audioUrl) : '',
    audioName: str(cur.audioName, 200),
    ready: bool(cur.ready, true),
    simSlot: Number(cur.simSlot) === 1 ? 1 : 2,
    audioRoute: str(cur.audioRoute, 80) || DEFAULT_SETTINGS.queue.audioRoute,
    playDelaySec: clampInt(cur.playDelaySec, 1, 0, 120),
    autoCutSec: clampInt(cur.autoCutSec, 35, 3, 900),
    ringTimeoutSec: clampInt(cur.ringTimeoutSec, 30, 5, 300),
    gapSec: clampInt(cur.gapSec, 5, 0, 300),
    state: ['running', 'paused', 'stopped'].includes(cur.state) ? cur.state : 'running',
  };
}
function sanitizeSms(input) {
  const cur = { ...clone(DEFAULT_SETTINGS.sms), ...(input && typeof input === 'object' ? input : {}) };
  return {
    state: ['running', 'paused', 'stopped'].includes(cur.state) ? cur.state : 'running',
    delaySec: clampInt(cur.delaySec, 4, 1, 120),
    maxBatch: 700,
  };
}
function sanitizeIvr(input) {
  const cur = { ...clone(DEFAULT_SETTINGS.ivr), ...(input && typeof input === 'object' ? input : {}) };
  const options = Array.isArray(cur.options) ? cur.options.slice(0, 9) : clone(DEFAULT_SETTINGS.ivr.options);
  return {
    enabled: bool(cur.enabled, true),
    greeting: str(cur.greeting, 2000),
    options: options.map((o) => ({
      digit: str(o && o.digit, 4).replace(/[^0-9*#]/g, '').slice(0, 2) || '1',
      label: str(o && o.label, 120),
      action: ['sms', 'callback', 'remove', 'forward', 'none'].includes(o && o.action) ? o.action : 'sms',
      response: str(o && o.response, 1000),
    })),
  };
}
function sanitizeWebhook(v) {
  const url = str(v, 1000).trim();
  return /^https?:\/\//i.test(url) ? url : '';
}
function getSetting(key) {
  const def = DEFAULT_SETTINGS[key];
  const raw = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
  if (raw) {
    try {
      const parsed = JSON.parse(raw.value);
      if (def && typeof def === 'object' && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ...clone(def), ...parsed };
      }
      return parsed;
    } catch { /* fall through to default */ }
  }
  if (key === 'ai') return sanitizeAi(def);
  if (key === 'queue') return sanitizeQueue(def);
  if (key === 'sms') return sanitizeSms(def);
  if (key === 'ivr') return sanitizeIvr(def);
  return def;
}
function setSetting(key, value) {
  db.prepare(`INSERT INTO settings (key,value,updated_at) VALUES (?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
    .run(key, JSON.stringify(value), now());
}
function getAllSettings() {
  return {
    ai: sanitizeAi(getSetting('ai')),
    queue: sanitizeQueue(getSetting('queue')),
    sms: sanitizeSms(getSetting('sms')),
    ivr: sanitizeIvr(getSetting('ivr')),
    webhookUrl: sanitizeWebhook(getSetting('webhookUrl')),
  };
}
function updateSettings(body) {
  if (body.ai && typeof body.ai === 'object') setSetting('ai', sanitizeAi({ ...getSetting('ai'), ...body.ai }));
  if (body.queue && typeof body.queue === 'object') setSetting('queue', sanitizeQueue({ ...getSetting('queue'), ...body.queue }));
  if (body.sms && typeof body.sms === 'object') setSetting('sms', sanitizeSms({ ...getSetting('sms'), ...body.sms }));
  if (body.ivr && typeof body.ivr === 'object') setSetting('ivr', sanitizeIvr({ ...getSetting('ivr'), ...body.ivr }));
  if ('webhookUrl' in body) setSetting('webhookUrl', sanitizeWebhook(body.webhookUrl));
  return getAllSettings();
}
// Seed keypad responses once so the queue page matches the IVR menu out of the box.
if (!db.prepare("SELECT value FROM settings WHERE key='keypad_seeded'").get()) {
  const count = db.prepare('SELECT COUNT(*) c FROM keypad_responses').get().c;
  if (count === 0) {
    const ins = db.prepare('INSERT INTO keypad_responses (digit,label,response,created_at) VALUES (?,?,?,?)');
    for (const o of DEFAULT_SETTINGS.ivr.options) ins.run(o.digit, o.label, o.response, now());
  }
  setSetting('keypad_seeded', true);
}

// ---- webhooks ----
function dispatchWebhook(event, data) {
  const url = sanitizeWebhook(getSetting('webhookUrl'));
  if (!url) return;
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-khansai-event': event },
    body: JSON.stringify({ event, timestamp: new Date().toISOString(), data }),
    signal: AbortSignal.timeout(5000),
  }).catch(() => {});
}

// ---- rooms / calls ----
function getRoomOrLatest(roomId) {
  if (roomId) return db.prepare('SELECT * FROM rooms WHERE room_id=?').get(String(roomId)) || null;
  return db.prepare('SELECT * FROM rooms ORDER BY created_at DESC, rowid DESC LIMIT 1').get() || null;
}
function parseContacts(text, maxItems = 5000) {
  const out = [];
  const rows = String(text || '').split(/\r?\n/);
  for (const raw of rows) {
    let line = raw.trim();
    if (!line) continue;
    // strip BOM / surrounding quotes
    line = line.replace(/^\uFEFF/, '').replace(/^"+|"+$/g, '');
    const parts = line.split(/[\t,;]/).map((s) => s.trim().replace(/^["']|["']$/g, ''));
    let number = parts[0] || '';
    if (!number) continue;
    if (out.length === 0 && /^(number|phone|mobile|contact|recipient)$/i.test(number)) continue;
    number = number.replace(/[^\d+]/g, '');
    if (!number) continue;
    const name = parts.slice(1).filter(Boolean).join(' ').slice(0, 80);
    out.push({ number, name });
    if (out.length >= maxItems) break;
  }
  return out;
}
function buildQueueContext(item) {
  const q = getSetting('queue');
  return {
    simSlot: Number(item.sim_slot) === 1 ? 1 : 2,
    ringTimeoutSec: item.ring_timeout_sec || q.ringTimeoutSec,
    maxDurationSec: item.max_duration_sec || 180,
    autoCutSec: item.auto_cut_sec || q.autoCutSec,
    audioUrl: q.audioUrl,
    audioName: q.audioName,
    aiMode: item.mode === 'ai',
    language: getSetting('ai').language,
    audioRoute: item.mode === 'ai' ? getSetting('ai').audioRoute : q.audioRoute,
  };
}
function effectiveAudioRoute(route, room) {
  const r = String(route || '').trim() || 'Phone Speaker';
  const headset = String(room?.headset || '').trim();
  // Wired/USB/Bluetooth route only exists when the phone actually reports that accessory.
  // Otherwise force the acoustic speaker path so the caller still hears the AI voice.
  if (/3\.5|wired|usb|bluetooth/i.test(r) && headset && !/wired|usb|bluetooth/i.test(headset)) {
    return 'Phone Speaker';
  }
  return r;
}
function createCall(body, defaults = {}) {
  const number = str(body.number ?? '', 40).replace(/[^\d+]/g, '');
  if (!number) throw new HttpError(400, 'number required');
  const room = getRoomOrLatest(body.roomId);
  if (!room) throw new HttpError(404, 'room not found — create pairing first');
  const simSlot = Number(body.simSlot) === 1 ? 1 : (Number(body.simSlot) === 2 ? 2 : (defaults.simSlot || 1));
  const source = str(body.source || defaults.source || 'single', 20);
  const aiMode = bool(body.aiMode, defaults.aiMode || false) || source === 'ai' || source === 'ai_bulk';
  const language = str(body.language || defaults.language || 'Auto / Hinglish', 60);
  const audioRoute = effectiveAudioRoute(
    str(body.audioRoute || defaults.audioRoute || getSetting('ai').audioRoute || 'Phone Speaker', 80),
    room,
  );
  const maxDurationSec = clampInt(body.maxDurationSec ?? defaults.maxDurationSec, 180, 15, 3600);
  const ringTimeoutSec = clampInt(body.ringTimeoutSec ?? defaults.ringTimeoutSec, 35, 5, 300);
  const autoCutSec = clampInt(body.autoCutSec ?? defaults.autoCutSec, 35, 3, 900);
  const name = str(body.name || '', 80);
  const info = db.prepare(`INSERT INTO calls
    (room_id,number,name,sim_slot,language,ai_mode,max_duration_sec,ring_timeout_sec,status,source,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(room.room_id, number, name, simSlot, language, aiMode ? 1 : 0, maxDurationSec, ringTimeoutSec, 'calling', source, now(), now());
  const callId = Number(info.lastInsertRowid);
  const payload = {
    number, name, simSlot, callId, ringTimeoutSec, maxDurationSec, autoCutSec,
    aiMode, language, source, audioRoute,
    audioUrl: defaults.audioUrl || '', audioName: defaults.audioName || '',
  };
  const jobId = addJob(room.room_id, 'CALL', payload, callId);
  return { ok: true, callId, jobId, roomId: room.room_id, number, simSlot };
}
function endActiveCall(body) {
  const room = getRoomOrLatest(body.roomId);
  if (!room) throw new HttpError(404, 'room not found — create pairing first');
  let callId = Number(body.callId) || 0;
  if (!callId) {
    const active = db.prepare("SELECT id FROM calls WHERE room_id=? AND status IN ('calling','active') ORDER BY id DESC LIMIT 1").get(room.room_id);
    if (active) callId = active.id;
  }
  const jobId = addJob(room.room_id, 'END_CALL', { callId }, callId || null);
  if (callId) logCall(callId, 'ended');
  return { ok: true, jobId, callId };
}

const FINAL_CALL_STATUSES = new Set(['completed', 'failed', 'ended', 'cancelled', 'missed', 'rejected', 'busy', 'no_answer', 'disconnected']);

// ---- Bulk queue runner: dispatch next waiting number when device is idle ----
let lastDispatchAt = 0;
function queueRunner() {
  const q = sanitizeQueue(getSetting('queue'));
  if (q.state !== 'running') return;
  const item = db.prepare("SELECT * FROM queue_items WHERE status='waiting' ORDER BY id LIMIT 1").get();
  if (!item) return;
  const room = getRoomOrLatest(item.room_id);
  if (!roomOnline(room)) return;
  const active = db.prepare("SELECT id FROM calls WHERE room_id=? AND status IN ('calling','active') LIMIT 1").get(room.room_id);
  if (active) return;
  const gapSec = Math.max(0, Number(item.delay_sec ?? q.gapSec ?? 5));
  if (now() - lastDispatchAt < gapSec * 1000) return;
  lastDispatchAt = now();
  const ctx = buildQueueContext(item);
  const aiMode = ctx.aiMode;
  const call = db.prepare(`INSERT INTO calls
    (room_id,number,name,sim_slot,language,ai_mode,max_duration_sec,ring_timeout_sec,status,source,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(room.room_id, item.number, item.name, ctx.simSlot, ctx.language, aiMode ? 1 : 0, ctx.maxDurationSec, ctx.ringTimeoutSec, 'calling', aiMode ? 'ai_bulk' : 'bulk', now(), now());
  const callId = Number(call.lastInsertRowid);
  addJob(room.room_id, 'CALL', {
    number: item.number, name: item.name, simSlot: ctx.simSlot,
    ringTimeoutSec: ctx.ringTimeoutSec, maxDurationSec: ctx.maxDurationSec,
    autoCutSec: ctx.autoCutSec, callId, aiMode, language: ctx.language,
    source: aiMode ? 'ai_bulk' : 'bulk', audioUrl: ctx.audioUrl, audioName: ctx.audioName,
    audioRoute: ctx.audioRoute,
  }, callId);
  db.prepare("UPDATE queue_items SET status='calling', call_id=?, room_id=?, updated_at=? WHERE id=?")
    .run(callId, room.room_id, now(), item.id);
}
setInterval(queueRunner, 2000).unref?.();

// ---- Stale call watchdog: a phone that never reports active/idle must not block the queue ----
const WATCHDOG_RING_GRACE_MS = 12_000;
const WATCHDOG_ACTIVE_GRACE_MS = 30_000;
function closeStuckQueueItem(callId, itemStatus, result) {
  db.prepare("UPDATE queue_items SET status=?, result=?, updated_at=? WHERE call_id=? AND status NOT IN ('done','failed')")
    .run(itemStatus, str(result || '', 500), now(), callId);
}
function staleCallSweep() {
  const t = now();
  // Queue rows stuck in 'calling' whose call already finished (or vanished) get reconciled.
  const stuckItems = db.prepare("SELECT * FROM queue_items WHERE status='calling'").all();
  for (const it of stuckItems) {
    const call = it.call_id ? db.prepare('SELECT * FROM calls WHERE id=?').get(it.call_id) : null;
    if (!call) {
      db.prepare("UPDATE queue_items SET status='failed', result=?, updated_at=? WHERE id=?").run('call row missing (watchdog)', t, it.id);
    } else if (FINAL_CALL_STATUSES.has(call.status)) {
      const ok = call.status === 'completed';
      db.prepare('UPDATE queue_items SET status=?, result=?, updated_at=? WHERE id=?')
        .run(ok ? 'done' : 'failed', str(call.status + ' (reconciled)', 500), t, it.id);
    }
  }
  const live = db.prepare("SELECT * FROM calls WHERE status IN ('calling','active')").all();
  if (!live.length) return;
  const q = sanitizeQueue(getSetting('queue'));
  const aiCfg = getSetting('ai');
  for (const c of live) {
    const idleMs = t - (Number(c.updated_at) || 0);
    const ringSec = Number(c.ring_timeout_sec) > 0 ? Number(c.ring_timeout_sec) : (q.ringTimeoutSec || 30);
    const maxDurSec = Number(c.max_duration_sec) > 0 ? Number(c.max_duration_sec) : (aiCfg.maxDurationSec || 180);
    let nextStatus = '';
    let detail = '';
    let durationSec = 0;
    if (c.status === 'calling' && idleMs > ringSec * 1000 + WATCHDOG_RING_GRACE_MS) {
      nextStatus = c.ai_mode ? 'failed' : 'no_answer';
      detail = `no answer / stale calling > ${ringSec}s (watchdog)`;
    } else if (c.status === 'active' && idleMs > maxDurSec * 1000 + WATCHDOG_ACTIVE_GRACE_MS) {
      nextStatus = 'completed';
      detail = `auto-cut > ${maxDurSec}s (watchdog)`;
      durationSec = Math.max(1, Math.min(maxDurSec, Math.round((t - (Number(c.created_at) || t)) / 1000)));
    }
    if (!nextStatus) continue;
    db.prepare('UPDATE calls SET status=?, updated_at=?, duration_sec=CASE WHEN ?>0 THEN ? ELSE duration_sec END WHERE id=?')
      .run(nextStatus, t, durationSec, durationSec, c.id);
    closeStuckQueueItem(c.id, nextStatus === 'completed' ? 'done' : 'failed', detail);
    // Ask the phone to hang up if it is still holding the line for this call.
    const room = c.room_id ? db.prepare('SELECT * FROM rooms WHERE room_id=?').get(c.room_id) : null;
    if (room && roomOnline(room)) addJob(room.room_id, 'END_CALL', { callId: c.id }, c.id);
    dispatchWebhook('call.completed', { callId: c.id, number: c.number || '', status: nextStatus, durationSec, detail });
  }
}
setInterval(staleCallSweep, 3000).unref?.();

// ---- Bulk SMS runner: paced dispatch (one SMS at a time) ----
let lastSmsDispatchAt = 0;
function smsRunner() {
  const s = sanitizeSms(getSetting('sms'));
  if (s.state !== 'running') return;
  const pending = db.prepare("SELECT * FROM sms_log WHERE direction='out' AND status='pending' AND (job_id IS NULL OR job_id=0) ORDER BY id LIMIT 1").get();
  if (!pending) return;
  const sending = db.prepare("SELECT id FROM sms_log WHERE direction='out' AND status='sending' LIMIT 1").get();
  if (sending) return;
  const room = getRoomOrLatest(pending.room_id);
  if (!roomOnline(room)) return;
  if (now() - lastSmsDispatchAt < s.delaySec * 1000) return;
  lastSmsDispatchAt = now();
  const jobId = addJob(room.room_id, 'SEND_SMS', {
    number: pending.number, message: pending.message, simSlot: Number(pending.sim_slot) === 1 ? 1 : 2, smsId: pending.id, name: pending.name || '',
  });
  db.prepare("UPDATE sms_log SET status='sending', job_id=?, room_id=? WHERE id=?").run(jobId, room.room_id, pending.id);
}
setInterval(smsRunner, 1500).unref?.();

// ---- AI reply (Groq first when keyed, OpenRouter fallback with failover chain) ----
function aiProviderMode() {
  if (AI_PROVIDER === 'openrouter') return OPENROUTER_API_KEY ? 'openrouter' : 'manual';
  if (AI_PROVIDER === 'groq') return GROQ_API_KEY ? 'groq' : 'manual';
  if (GROQ_API_KEY) return 'groq';
  if (OPENROUTER_API_KEY) return 'openrouter';
  return 'manual';
}
function aiStatusInfo() {
  const mode = aiProviderMode();
  const configured = getSetting('ai').models?.[0];
  const model = mode === 'groq' ? GROQ_MODEL : (mode === 'openrouter' ? (configured || AI_MODEL) : '');
  return { mode, model };
}
// ---- Speech-to-text (Groq Whisper) for the automatic call conversation loop ----
function sttLanguageFor(language) {
  const l = String(language || '').toLowerCase();
  if (/\bhindi\b/.test(l) && !/english|auto|hinglish/.test(l)) return 'hi';
  if (/\benglish\b/.test(l) && !/hindi|auto|hinglish/.test(l)) return 'en';
  return ''; // Auto / Hinglish -> let Whisper detect
}
async function sttTranscribe({ audio, mime = 'audio/webm', language = '' }) {
  if (!GROQ_API_KEY) throw new HttpError(503, 'GROQ_API_KEY set nahi hai — server environment me Groq key daalein');
  if (!audio || !audio.length) throw new HttpError(400, 'audio required');
  const ext = /mp4|m4a|aac/.test(mime) ? 'mp4' : /mpeg|mp3/.test(mime) ? 'mp3' : /wav/.test(mime) ? 'wav' : /ogg/.test(mime) ? 'ogg' : 'webm';
  const fd = new FormData();
  fd.append('file', new Blob([audio], { type: mime || 'audio/webm' }), `caller.${ext}`);
  fd.append('model', GROQ_STT_MODEL);
  const lang = sttLanguageFor(language);
  if (lang) fd.append('language', lang);
  fd.append('response_format', 'json');
  fd.append('temperature', '0');
  fd.append('prompt', 'Phone call with an Indian caller speaking Hindi, Hinglish or English. Transcribe the caller speech exactly; ignore background noise.');
  let r;
  try {
    r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${GROQ_API_KEY}` },
      body: fd,
      signal: AbortSignal.timeout(30000),
    });
  } catch (e) {
    throw new HttpError(502, 'STT provider reachable nahi: ' + String(e?.message || e));
  }
  const raw = await r.text().catch(() => '');
  let payload = {};
  try { payload = raw ? JSON.parse(raw) : {}; } catch {}
  if (!r.ok) {
    const msg = payload?.error?.message || raw.slice(0, 200) || `Groq STT ${r.status}`;
    throw new HttpError(r.status === 429 ? 429 : 502, `STT failed (${r.status}): ${msg}`);
  }
  const text = String(payload?.text || '').trim().slice(0, 4000);
  return { ok: true, text, model: GROQ_STT_MODEL, language: lang || 'auto' };
}
async function aiReply({ transcript, history = [], systemPrompt = '', greeting = '', language = '' }) {
  const mode = aiProviderMode();
  if (mode === 'manual') return { mode: 'manual', reply: '' };
  const ai = sanitizeAi(getSetting('ai'));
  const sysBase = systemPrompt || ai.persona || DEFAULT_SETTINGS.ai.persona;
  const langLine = language || ai.language
    ? ` Preferred caller language: ${language || ai.language}. Reply in the caller's language (Hindi/Hinglish/English) naturally.`
    : '';
  const sys = sysBase + langLine +
    ' Keep every phone reply very short: one or two sentences, about 25 words maximum, so it speaks fast.';
  const greet = greeting || ai.openingGreeting;
  const messages = [{ role: 'system', content: sys }];
  const hist = Array.isArray(history) ? history.slice(-20) : [];
  if (greet && !(hist.length && hist[0].speaker === 'ai' && hist[0].text === greet)) {
    messages.push({ role: 'assistant', content: greet.replace(/\[[^\]]+\]/g, '').trim() });
  }
  for (const h of hist) {
    if (!h || !h.text) continue;
    messages.push({ role: h.speaker === 'caller' ? 'user' : 'assistant', content: String(h.text) });
  }
  messages.push({ role: 'user', content: String(transcript || '') });
  let lastErr = '';

  if (mode === 'groq') {
    // Fast phone-call chain: primary model with low reasoning effort first (gpt-oss-120b
    // otherwise spends seconds on hidden reasoning), then an instant model, then the rest.
    const groqModels = [...new Set([
      GROQ_MODEL,
      process.env.GROQ_FAST_MODEL || 'llama-3.1-8b-instant',
      'qwen/qwen3.8-27b',
    ].filter(Boolean))];
    for (const model of groqModels) {
      try {
        const body = { model, messages, max_tokens: 120, temperature: 0.6 };
        if (/gpt-oss/i.test(model)) body.reasoning_effort = 'low';
        const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${GROQ_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(20000),
        });
        if (!r.ok) {
          const errText = await r.text().catch(() => '');
          let detail = '';
          try { detail = JSON.parse(errText)?.error?.message || ''; } catch {}
          lastErr = `Groq ${r.status} (${model})${detail ? ': ' + detail.slice(0, 160) : ''}`;
          continue;
        }
        const j = await r.json();
        const reply = (j?.choices?.[0]?.message?.content || '').trim();
        if (reply) return { mode: 'groq', model, reply };
        lastErr = `empty Groq reply (${model})`;
      } catch (e) {
        lastErr = `Groq error (${model}): ${String(e?.message || e)}`;
      }
    }
    if (!OPENROUTER_API_KEY) return { mode: 'error', reply: '', detail: lastErr || 'Groq failed' };
  }

  const chain = [ai.models?.[0] || AI_MODEL, ai.models?.[1], ai.models?.[2]].filter(Boolean);
  const models = chain.length ? [...new Set(chain)] : [AI_MODEL];
  for (const model of models) {
    try {
      const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${OPENROUTER_API_KEY}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://calling.khansirai.cloud',
          'X-Title': "Khan Sir's AI Bridge",
        },
        body: JSON.stringify({ model, messages, max_tokens: 220, temperature: 0.7 }),
        signal: AbortSignal.timeout(20000),
      });
      if (!r.ok) { lastErr = `${lastErr ? lastErr + ' | ' : ''}OpenRouter ${r.status} (${model})`; continue; }
      const j = await r.json();
      const reply = (j?.choices?.[0]?.message?.content || '').trim();
      if (reply) return { mode: 'openrouter', model, reply };
      lastErr = `empty reply (${model})`;
    } catch (e) {
      lastErr = String(e?.message || e);
    }
  }
  return { mode: 'error', reply: '', detail: lastErr || 'AI provider failed' };
}

// ---- API key auth + rate limit ----
const rateBuckets = new Map();
function clientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  if (xf) return String(xf).split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}
function rateLimited(ip) {
  const t = now();
  const arr = (rateBuckets.get(ip) || []).filter((x) => t - x < 60_000);
  if (arr.length >= 60) { rateBuckets.set(ip, arr); return true; }
  arr.push(t);
  rateBuckets.set(ip, arr);
  return false;
}
function v1Auth(req) {
  const h = String(req.headers.authorization || '');
  const m = /^Bearer\s+(.+)$/i.exec(h);
  const key = (m ? m[1] : (req.headers['x-api-key'] || '')).toString().trim();
  if (!key) return null;
  const row = db.prepare('SELECT * FROM api_keys WHERE key=? AND active=1').get(key);
  if (!row) return null;
  db.prepare('UPDATE api_keys SET last_used=? WHERE id=?').run(now(), row.id);
  return row;
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.apk': 'application/vnd.android.package-archive',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.webm': 'audio/webm',
};
function serveStatic(req, res, urlPath) {
  const file = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const full = join(ROOT, 'public', file);
  if (!full.startsWith(join(ROOT, 'public')) || !existsSync(full) || statSync(full).isDirectory()) return json(res, 404, { error: 'not found' });
  const body = readFileSync(full);
  res.writeHead(200, { 'Content-Type': MIME[extname(full).toLowerCase()] || 'application/octet-stream', 'Content-Length': body.length });
  res.end(req.method === 'HEAD' ? undefined : body);
}
function serveMedia(req, res, urlPath) {
  const name = basename(urlPath.replace(/^\/media\//, ''));
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return json(res, 404, { error: 'not found' });
  const full = join(UPLOAD_DIR, name);
  if (!existsSync(full)) return json(res, 404, { error: 'not found' });
  const size = statSync(full).size;
  const type = MIME[extname(name).toLowerCase()] || 'application/octet-stream';
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m) {
      let start = m[1] ? Number(m[1]) : 0;
      let end = m[2] ? Number(m[2]) : size - 1;
      if (Number.isNaN(start) || start < 0) start = 0;
      if (Number.isNaN(end) || end >= size) end = size - 1;
      if (start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` });
        return res.end();
      }
      const chunk = readFileSync(full).subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Type': type, 'Content-Length': chunk.length,
        'Content-Range': `bytes ${start}-${end}/${size}`, 'Accept-Ranges': 'bytes',
      });
      return res.end(req.method === 'HEAD' ? undefined : chunk);
    }
  }
  const body = readFileSync(full);
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length, 'Accept-Ranges': 'bytes' });
  res.end(req.method === 'HEAD' ? undefined : body);
}

async function handleRequest(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  if (p === '/health') return json(res, 200, { ok: true, service: 'khansai-ai-bridge', time: new Date().toISOString() });

  // uploaded queue audio (public so browser <audio> can play it)
  if (p.startsWith('/media/') && (req.method === 'GET' || req.method === 'HEAD')) return serveMedia(req, res, p);

  // ---- Third-party API v1 (Bearer API key, rate limited) ----
  if (p.startsWith('/api/v1/')) {
    if (rateLimited(clientIp(req))) return json(res, 429, { error: 'rate limit exceeded: 60 req/min per IP' });
    if (!v1Auth(req)) return json(res, 401, { error: 'missing or invalid API key — use Authorization: Bearer YOUR_API_KEY' });
    if (req.method === 'GET' && p === '/api/v1/status') {
      const room = getRoomOrLatest(null);
      return json(res, 200, {
        ok: true, server: "Khan Sir's AI Bridge", time: new Date().toISOString(),
        room: room ? { roomId: room.room_id, online: roomOnline(room) } : null,
        queueState: getSetting('queue').state, smsState: getSetting('sms').state,
        ai: aiStatusInfo(),
      });
    }
    if (req.method === 'POST' && p === '/api/v1/calls') {
      const b = await readBody(req);
      const out = createCall({ ...b, source: 'api', aiMode: !!b.aiMode }, { source: 'api' });
      return json(res, 200, out);
    }
    if (req.method === 'POST' && p === '/api/v1/calls/end') {
      const b = await readBody(req);
      return json(res, 200, endActiveCall(b));
    }
    if (req.method === 'POST' && p === '/api/v1/sms/send') {
      const b = await readBody(req);
      const room = getRoomOrLatest(b.roomId);
      if (!room) return json(res, 404, { error: 'room not found — pair an Android device first' });
      let recipients = [];
      if (Array.isArray(b.recipients) && b.recipients.length) {
        recipients = b.recipients.map((r) => ({
          number: String(typeof r === 'object' ? r.number || '' : r).replace(/[^\d+]/g, ''),
          name: str(typeof r === 'object' ? r.name : '', 80),
        })).filter((r) => r.number);
      } else if (Array.isArray(b.numbers)) {
        recipients = b.numbers.map((n) => ({ number: String(n).replace(/[^\d+]/g, ''), name: '' })).filter((r) => r.number);
      } else if (b.number) {
        recipients = [{ number: String(b.number).replace(/[^\d+]/g, ''), name: str(b.name || '', 80) }];
      } else if (b.numbersText) {
        recipients = parseContacts(b.numbersText, 101);
      }
      if (!recipients.length) return json(res, 400, { error: 'number or numbers required' });
      if (recipients.length > 100) return json(res, 400, { error: 'Bulk SMS accepts up to 100 numbers per request' });
      const template = str(b.message || b.template || '', 4000);
      if (!template) return json(res, 400, { error: 'message required' });
      const simSlot = Number(b.simSlot) === 1 ? 1 : 2;
      const batchId = rid(6);
      const ins = db.prepare('INSERT INTO sms_log (room_id,number,name,message,direction,status,sim_slot,batch_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)');
      for (const r of recipients) {
        ins.run(room.room_id, r.number, r.name, template.split('{name}').join(r.name || ''), 'out', 'pending', simSlot, batchId, now());
      }
      setSetting('sms', sanitizeSms({ ...getSetting('sms'), state: 'running' }));
      return json(res, 200, { ok: true, accepted: recipients.length, batchId });
    }
    return json(res, 404, { error: 'not found' });
  }

  // ---- Dashboard API (admin) ----
  if (p.startsWith('/api/') && !p.startsWith('/api/device/')) {
    if (!isAdmin(req)) return json(res, 401, { error: 'admin token required (set ADMIN_TOKEN)' });
  }

  // ---- Free natural TTS (Edge neural voices, no API key) ----
  if (req.method === 'GET' && p === '/api/tts/voices') {
    return json(res, 200, {
      provider: 'edge-neural',
      free: true,
      defaultVoice: 'hi-IN-SwaraNeural',
      voices: EDGE_VOICES,
    });
  }
  if (req.method === 'POST' && p === '/api/tts') {
    const b = await readBody(req, 32_000);
    const text = str(b.text || '', 4000);
    if (!text.trim()) return json(res, 400, { error: 'text required' });
    const language = str(b.language || '', 60);
    const voice = str(b.voice || '', 120);
    let out;
    try {
      out = await synthesizeTtsCached({ text, voice, language, rate: b.rate });
    } catch (e) {
      return json(res, 502, { error: 'TTS failed: ' + String(e?.message || e) });
    }
    const audio = out.audio;
    res.writeHead(200, {
      'Content-Type': 'audio/mpeg',
      'Content-Length': audio.length,
      'Cache-Control': 'private, max-age=3600',
      'X-TTS-Provider': 'edge-neural',
      'X-TTS-Voice': out.voice,
    });
    return res.end(audio);
  }

  if (req.method === 'POST' && p === '/api/stt') {
    const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() || 'audio/webm';
    if (!/^audio\/|^application\/octet-stream$/.test(mime)) {
      return json(res, 415, { error: 'audio body chahiye (Content-Type: audio/webm|audio/mp4|audio/mpeg|audio/wav)' });
    }
    const language = url.searchParams.get('language') || req.headers['x-stt-language'] || '';
    const audio = await readRawBody(req, STT_MAX_BYTES);
    const out = await sttTranscribe({ audio, mime, language: String(language).slice(0, 60) });
    return json(res, 200, out);
  }
  if (req.method === 'GET' && p === '/api/stt/status') {
    return json(res, 200, { available: !!GROQ_API_KEY, model: GROQ_STT_MODEL, maxBytes: STT_MAX_BYTES });
  }
  if (req.method === 'GET' && p === '/api/status') {
    const rooms = db.prepare('SELECT * FROM rooms ORDER BY created_at DESC, rowid DESC').all();
    const counts = {
      calls: db.prepare('SELECT COUNT(*) c FROM calls').get().c,
      waiting: db.prepare("SELECT COUNT(*) c FROM queue_items WHERE status='waiting'").get().c,
      sms: db.prepare('SELECT COUNT(*) c FROM sms_log').get().c,
      queueDone: db.prepare("SELECT COUNT(*) c FROM queue_items WHERE status='done'").get().c,
      queueFailed: db.prepare("SELECT COUNT(*) c FROM queue_items WHERE status='failed'").get().c,
      queueTotal: db.prepare('SELECT COUNT(*) c FROM queue_items').get().c,
      aiCalls: db.prepare("SELECT COUNT(*) c FROM calls WHERE ai_mode=1 OR source='ai' OR source='ai_bulk'").get().c,
      smsPending: db.prepare("SELECT COUNT(*) c FROM sms_log WHERE direction='out' AND status IN ('pending','sending')").get().c,
      smsSent: db.prepare("SELECT COUNT(*) c FROM sms_log WHERE direction='out' AND status='sent'").get().c,
      smsFailed: db.prepare("SELECT COUNT(*) c FROM sms_log WHERE direction='out' AND status='failed'").get().c,
    };
    const activeCalls = db.prepare("SELECT * FROM calls WHERE status IN ('calling','active') ORDER BY id DESC LIMIT 10").all();
    return json(res, 200, {
      serverUrl: process.env.PUBLIC_URL || `http://${req.headers.host}`,
      ai: aiStatusInfo(),
      queueState: getSetting('queue').state,
      smsState: getSetting('sms').state,
      rooms: rooms.map((r) => ({ ...r, online: roomOnline(r) })),
      counts, activeCalls,
    });
  }

  if (req.method === 'GET' && p === '/api/settings') return json(res, 200, getAllSettings());
  if (req.method === 'POST' && p === '/api/settings') {
    const b = await readBody(req);
    return json(res, 200, { ok: true, settings: updateSettings(b) });
  }

  if (req.method === 'POST' && p === '/api/pairing') {
    const roomId = rid(4);
    const code = String(Math.floor(100000 + Math.random() * 900000));
    const exp = now() + 10 * 60 * 1000;
    db.prepare('INSERT INTO rooms (room_id,device_token,pairing_code,pairing_expires,created_at) VALUES (?,?,?,?,?)')
      .run(roomId, '', code, exp, now());
    return json(res, 200, { roomId, pairingCode: code, expiresAt: exp, serverUrl: process.env.PUBLIC_URL || `http://${req.headers.host}` });
  }

  // ---- calls ----
  if (req.method === 'POST' && p === '/api/calls') {
    const b = await readBody(req);
    return json(res, 200, createCall(b));
  }
  if (req.method === 'POST' && p === '/api/calls/end') {
    const b = await readBody(req);
    return json(res, 200, endActiveCall(b));
  }
  if (req.method === 'GET' && p === '/api/calls') {
    const limit = clampInt(url.searchParams.get('limit'), 200, 1, 1000);
    const roomId = url.searchParams.get('roomId');
    const rows = roomId
      ? db.prepare('SELECT * FROM calls WHERE room_id=? ORDER BY id DESC LIMIT ?').all(roomId, limit)
      : db.prepare('SELECT * FROM calls ORDER BY id DESC LIMIT ?').all(limit);
    return json(res, 200, rows);
  }

  // ---- queue ----
  if (req.method === 'POST' && p === '/api/queue/bulk') {
    const b = await readBody(req);
    const room = getRoomOrLatest(b.roomId);
    if (!room) return json(res, 404, { error: 'room not found — create pairing first' });
    const q = sanitizeQueue(getSetting('queue'));
    const contacts = parseContacts(b.numbersText, 5000);
    const simSlot = Number(b.simSlot) === 1 ? 1 : (Number(b.simSlot) === 2 ? 2 : q.simSlot);
    const delaySec = clampInt(b.delaySec, q.gapSec, 0, 300);
    const ringTimeoutSec = clampInt(b.ringTimeoutSec, q.ringTimeoutSec, 5, 300);
    const maxDurationSec = clampInt(b.maxDurationSec, 180, 15, 3600);
    const autoCutSec = clampInt(b.autoCutSec, q.autoCutSec, 3, 900);
    const mode = b.mode === 'ai' ? 'ai' : 'calls';
    const ins = db.prepare(`INSERT INTO queue_items
      (room_id,number,name,sim_slot,status,delay_sec,ring_timeout_sec,max_duration_sec,auto_cut_sec,mode,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
    let added = 0;
    for (const c of contacts) {
      ins.run(room.room_id, c.number, c.name, simSlot, 'waiting', delaySec, ringTimeoutSec, maxDurationSec, autoCutSec, mode, now(), now());
      added++;
    }
    return json(res, 200, { ok: true, added, skipped: String(b.numbersText || '').split(/\r?\n/).filter((s) => s.trim()).length - added });
  }
  if (req.method === 'POST' && p === '/api/queue/state') {
    const b = await readBody(req);
    const action = String(b.action || '');
    const q = sanitizeQueue(getSetting('queue'));
    if (action === 'start' || action === 'resume') q.state = 'running';
    else if (action === 'pause') q.state = 'paused';
    else if (action === 'stop') q.state = 'stopped';
    else return json(res, 400, { error: 'action must be start, pause or stop' });
    setSetting('queue', q);
    if (q.state === 'running') { /* allow immediate dispatch after start */ lastDispatchAt = 0; }
    return json(res, 200, { ok: true, state: q.state });
  }
  if (req.method === 'GET' && p === '/api/queue') {
    const rows = db.prepare(`SELECT q.*, c.status AS call_status, c.duration_sec AS duration_sec
      FROM queue_items q LEFT JOIN calls c ON c.id = q.call_id
      ORDER BY q.id DESC LIMIT 500`).all();
    return json(res, 200, rows);
  }
  if (req.method === 'POST' && p === '/api/queue/clear') {
    const b = await readBody(req);
    const status = ['done', 'failed', 'done_failed'].includes(b.status) ? b.status : 'done';
    if (status === 'done_failed') db.prepare("DELETE FROM queue_items WHERE status IN ('done','failed')").run();
    else db.prepare('DELETE FROM queue_items WHERE status=?').run(status);
    return json(res, 200, { ok: true });
  }
  const queueIdMatch = /^\/api\/queue\/(\d+)$/.exec(p);
  if (queueIdMatch && req.method === 'DELETE') {
    db.prepare('DELETE FROM queue_items WHERE id=?').run(Number(queueIdMatch[1]));
    return json(res, 200, { ok: true });
  }

  // ---- SMS ----
  if (req.method === 'POST' && p === '/api/sms') {
    const b = await readBody(req);
    const room = getRoomOrLatest(b.roomId);
    if (!room) return json(res, 404, { error: 'room not found — create pairing first' });
    const number = String(b.number || '').replace(/[^\d+]/g, '');
    const message = str(b.message || '', 4000);
    if (!number || !message) return json(res, 400, { error: 'number and message required' });
    const simSlot = Number(b.simSlot) === 1 ? 1 : 2;
    const info = db.prepare('INSERT INTO sms_log (room_id,number,message,direction,status,sim_slot,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(room.room_id, number, message, 'out', 'pending', simSlot, now());
    const smsId = Number(info.lastInsertRowid);
    const jobId = addJob(room.room_id, 'SEND_SMS', { number, message, simSlot, smsId });
    db.prepare("UPDATE sms_log SET job_id=?, status='sending' WHERE id=?").run(jobId, smsId);
    return json(res, 200, { ok: true, jobId, smsId });
  }
  if (req.method === 'POST' && p === '/api/sms/bulk') {
    const b = await readBody(req);
    const room = getRoomOrLatest(b.roomId);
    if (!room) return json(res, 404, { error: 'room not found — create pairing first' });
    const contacts = parseContacts(b.numbersText ?? b.recipientsText ?? '', 701);
    if (!contacts.length) return json(res, 400, { error: 'recipients required' });
    if (contacts.length > 700) return json(res, 400, { error: 'max 700 recipients per batch' });
    const template = str(b.message ?? b.template ?? '', 4000);
    if (!template) return json(res, 400, { error: 'message template required' });
    const simSlot = Number(b.simSlot) === 1 ? 1 : 2;
    const delaySec = clampInt(b.delaySec, 4, 1, 60);
    const batchId = rid(6);
    const ins = db.prepare('INSERT INTO sms_log (room_id,number,name,message,direction,status,sim_slot,batch_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)');
    for (const c of contacts) {
      ins.run(room.room_id, c.number, c.name, template.split('{name}').join(c.name || ''), 'out', 'pending', simSlot, batchId, now());
    }
    const s = sanitizeSms({ ...getSetting('sms'), state: 'running', delaySec });
    setSetting('sms', s);
    lastSmsDispatchAt = 0;
    return json(res, 200, { ok: true, added: contacts.length, batchId, delaySec });
  }
  if (req.method === 'POST' && p === '/api/sms/state') {
    const b = await readBody(req);
    const action = String(b.action || '');
    const s = sanitizeSms(getSetting('sms'));
    if (action === 'start' || action === 'resume') s.state = 'running';
    else if (action === 'pause') s.state = 'paused';
    else if (action === 'stop') {
      s.state = 'stopped';
      db.prepare("UPDATE sms_log SET status='cancelled' WHERE direction='out' AND status='pending'").run();
    } else return json(res, 400, { error: 'action must be start, pause or stop' });
    setSetting('sms', s);
    if (s.state === 'running') lastSmsDispatchAt = 0;
    return json(res, 200, { ok: true, state: s.state });
  }
  if (req.method === 'GET' && p === '/api/sms') {
    const limit = clampInt(url.searchParams.get('limit'), 200, 1, 1000);
    return json(res, 200, db.prepare('SELECT * FROM sms_log ORDER BY id DESC LIMIT ?').all(limit));
  }

  // ---- transcripts ----
  if (req.method === 'GET' && p === '/api/transcripts') {
    const callId = url.searchParams.get('callId');
    if (callId) return json(res, 200, db.prepare('SELECT * FROM transcripts WHERE call_id=? ORDER BY id ASC LIMIT 500').all(Number(callId)));
    return json(res, 200, db.prepare('SELECT * FROM transcripts ORDER BY id DESC LIMIT 200').all());
  }
  if (req.method === 'POST' && p === '/api/transcripts') {
    const b = await readBody(req);
    db.prepare('INSERT INTO transcripts (call_id,room_id,speaker,text,created_at) VALUES (?,?,?,?,?)')
      .run(b.callId || null, b.roomId || null, b.speaker || 'caller', str(b.text || '', 4000), now());
    return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && p === '/api/ai/reply') {
    const b = await readBody(req);
    try {
      const out = await aiReply(b);
      if (b.callId && out.reply) {
        db.prepare('INSERT INTO transcripts (call_id,room_id,speaker,text,created_at) VALUES (?,?,?,?,?)')
          .run(b.callId, b.roomId || null, 'ai', out.reply, now());
      }
      // Optional one-round-trip audio: synthesize Edge TTS right after the reply so the
      // browser does not need a second HTTP round trip before playback.
      if (out.reply && b.withAudio) {
        try {
          const tts = await synthesizeTtsCached({
            text: out.reply,
            voice: b.voice || '',
            language: b.language || '',
            rate: b.rate,
          });
          out.audioBase64 = tts.audio.toString('base64');
          out.audioMime = 'audio/mpeg';
          out.voice = tts.voice;
        } catch (e) {
          out.ttsError = String(e?.message || e);
        }
      }
      return json(res, 200, out);
    } catch (e) { return json(res, 200, { mode: 'error', reply: '', detail: String(e.message || e) }); }
  }

  // ---- API keys ----
  if (req.method === 'GET' && p === '/api/keys') return json(res, 200, db.prepare('SELECT * FROM api_keys ORDER BY id DESC').all());
  if (req.method === 'POST' && p === '/api/keys') {
    const b = await readBody(req);
    const name = str(b.name || 'Third-party API key', 80);
    const key = `ksb_live_${rid(24)}`;
    const info = db.prepare('INSERT INTO api_keys (name,key,active,created_at) VALUES (?,?,?,?)').run(name, key, 1, now());
    const row = db.prepare('SELECT * FROM api_keys WHERE id=?').get(Number(info.lastInsertRowid));
    return json(res, 200, { ok: true, key: row });
  }
  const keyMatch = /^\/api\/keys\/(\d+)$/.exec(p);
  if (keyMatch && req.method === 'DELETE') {
    db.prepare('UPDATE api_keys SET active=0 WHERE id=?').run(Number(keyMatch[1]));
    return json(res, 200, { ok: true });
  }

  // ---- audio upload ----
  if (req.method === 'POST' && p === '/api/audio') {
    const b = await readBody(req, 12_000_000);
    const filename = str(b.filename || 'audio.mp3', 200);
    let b64 = String(b.data || '');
    const dm = /^data:([^;]+);base64,(.*)$/s.exec(b64);
    if (dm) b64 = dm[2];
    b64 = b64.replace(/\s+/g, '');
    let buf;
    try { buf = Buffer.from(b64, 'base64'); } catch { throw new HttpError(400, 'invalid audio data'); }
    if (!buf.length) throw new HttpError(400, 'empty audio file');
    if (buf.length > MAX_UPLOAD_BYTES) throw new HttpError(413, 'audio file too large (max 8 MB)');
    const ext = (extname(filename).toLowerCase() || '.mp3');
    const allowed = ['.mp3', '.wav', '.ogg', '.m4a', '.aac', '.webm'];
    const safeExt = allowed.includes(ext) ? ext : '.mp3';
    const stored = `q_${Date.now()}_${rid(4)}${safeExt}`;
    writeFileSync(join(UPLOAD_DIR, stored), buf);
    return json(res, 200, { ok: true, url: `/media/${stored}`, name: filename, size: buf.length });
  }

  // ---- webhook test ----
  if (req.method === 'POST' && p === '/api/webhook/test') {
    const target = sanitizeWebhook(getSetting('webhookUrl'));
    if (!target) return json(res, 400, { error: 'webhook URL set nahi hai — pehle Save Webhook karein' });
    try {
      const r = await fetch(target, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-khansai-event': 'test' },
        body: JSON.stringify({ event: 'test', timestamp: new Date().toISOString(), data: { message: "Khan Sir's AI Bridge webhook test" } }),
        signal: AbortSignal.timeout(8000),
      });
      return json(res, 200, { ok: r.ok, status: r.status });
    } catch (e) { return json(res, 200, { ok: false, error: String(e?.message || e) }); }
  }

  // ---- keypad responses / IVR events ----
  if (req.method === 'GET' && p === '/api/keypad-responses') return json(res, 200, db.prepare('SELECT * FROM keypad_responses ORDER BY digit, id').all());
  if (req.method === 'POST' && p === '/api/keypad-responses') {
    const b = await readBody(req);
    const digit = str(b.digit || '', 4).replace(/[^0-9*#]/g, '').slice(0, 2);
    const response = str(b.response || '', 1000);
    if (!digit || !response) return json(res, 400, { error: 'digit and response required' });
    const info = db.prepare('INSERT INTO keypad_responses (digit,label,response,created_at) VALUES (?,?,?,?)')
      .run(digit, str(b.label || '', 120), response, now());
    return json(res, 200, { ok: true, item: db.prepare('SELECT * FROM keypad_responses WHERE id=?').get(Number(info.lastInsertRowid)) });
  }
  const kpMatch = /^\/api\/keypad-responses\/(\d+)$/.exec(p);
  if (kpMatch && req.method === 'DELETE') {
    db.prepare('DELETE FROM keypad_responses WHERE id=?').run(Number(kpMatch[1]));
    return json(res, 200, { ok: true });
  }
  if (req.method === 'GET' && p === '/api/ivr/events') return json(res, 200, db.prepare('SELECT * FROM ivr_events ORDER BY id DESC LIMIT 200').all());

  // ---- Device API (Android agent) ----
  if (req.method === 'POST' && p === '/api/device/pair') {
    const b = await readBody(req);
    const room = db.prepare('SELECT * FROM rooms WHERE room_id=?').get(String(b.roomId || ''));
    if (!room || room.pairing_code !== String(b.pairingCode || '') || room.pairing_expires < now())
      return json(res, 403, { error: 'invalid or expired pairing code' });
    const token = rid(24);
    db.prepare('UPDATE rooms SET device_token=?, device_name=?, paired=1, last_seen=? WHERE room_id=?')
      .run(token, str(b.deviceName || 'Android phone', 120), now(), room.room_id);
    return json(res, 200, { ok: true, roomId: room.room_id, token });
  }

  if (p.startsWith('/api/device/')) {
    const roomId = url.searchParams.get('roomId') || req.headers['x-room-id'];
    const token = url.searchParams.get('token') || req.headers['x-device-token'];
    const room = roomId ? db.prepare('SELECT * FROM rooms WHERE room_id=?').get(String(roomId)) : null;
    if (!room || !room.device_token || room.device_token !== token) return json(res, 401, { error: 'device token invalid' });
    db.prepare('UPDATE rooms SET last_seen=? WHERE room_id=?').run(now(), roomId);

    if (req.method === 'GET' && p === '/api/device/jobs') {
      const jobs = db.prepare("SELECT * FROM jobs WHERE room_id=? AND status='pending' ORDER BY id LIMIT 10").all(roomId)
        .map((j) => ({ id: j.id, type: j.type, payload: JSON.parse(j.payload), callId: j.call_id }));
      if (jobs.length) db.prepare("UPDATE jobs SET status='delivered', updated_at=? WHERE room_id=? AND status='pending'").run(now(), roomId);
      return json(res, 200, { jobs });
    }
    if (req.method === 'POST' && p === '/api/device/result') {
      const b = await readBody(req);
      const jobId = Number(b.jobId) || 0;
      const job = jobId ? db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId) : null;
      const status = str(b.status || (b.ok ? 'completed' : 'failed'), 30);
      db.prepare('UPDATE jobs SET status=?, result=?, updated_at=? WHERE id=?')
        .run(b.ok ? 'done' : 'failed', str(b.detail || '', 2000), now(), jobId);
      const callId = Number(b.callId) || Number(job?.call_id) || 0;
      if (callId) {
        db.prepare('UPDATE calls SET status=?, updated_at=? WHERE id=?').run(status, now(), callId);
        if (Number(b.durationSec) > 0) db.prepare('UPDATE calls SET duration_sec=? WHERE id=?').run(Number(b.durationSec), callId);
        if (FINAL_CALL_STATUSES.has(status)) {
          const itemStatus = b.ok ? 'done' : 'failed';
          db.prepare("UPDATE queue_items SET status=?, result=?, updated_at=? WHERE call_id=? AND status NOT IN ('done','failed')")
            .run(itemStatus, str(b.detail || '', 500), now(), callId);
          const callRow = db.prepare('SELECT * FROM calls WHERE id=?').get(callId);
          dispatchWebhook('call.completed', { callId, number: callRow?.number || '', status, durationSec: Number(b.durationSec) || callRow?.duration_sec || 0 });
        }
      }
      if (job && job.type === 'SEND_SMS') {
        const smsStatus = b.ok ? (status === 'delivered' ? 'delivered' : 'sent') : 'failed';
        db.prepare('UPDATE sms_log SET status=? WHERE job_id=? AND direction=?').run(smsStatus, jobId, 'out');
      }
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/device/event') {
      const b = await readBody(req);
      if (b.type === 'SMS_RECEIVED') {
        const from = String(b.from || '');
        const body = str(b.body || '', 4000);
        db.prepare('INSERT INTO sms_log (room_id,number,message,direction,status,created_at) VALUES (?,?,?,?,?,?)')
          .run(roomId, from, body, 'in', 'received', now());
        dispatchWebhook('incoming_sms', { from, body, roomId });
        return json(res, 200, { ok: true });
      }
      if (b.type === 'CALL_STATE' || b.type === 'CALL_INCOMING') {
        const number = String(b.number || '').replace(/[^\d+]/g, '');
        const state = str(b.state || (b.type === 'CALL_INCOMING' ? 'ringing' : 'ringing'), 30);
        let callId = Number(b.callId) || 0;
        if (!callId) {
          const existing = db.prepare(`SELECT id FROM calls WHERE room_id=? AND number=? AND source='inbound'
            AND status IN ('ringing','incoming','active') ORDER BY id DESC LIMIT 1`).get(roomId, number);
          if (existing) callId = existing.id;
          else if (number) {
            const info = db.prepare("INSERT INTO calls (room_id,number,name,sim_slot,status,source,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
              .run(roomId, number, str(b.name || '', 80), 1, state, 'inbound', now(), now());
            callId = Number(info.lastInsertRowid);
          }
        }
        if (callId) {
          db.prepare('UPDATE calls SET status=?, updated_at=? WHERE id=?').run(state, now(), callId);
          if (FINAL_CALL_STATUSES.has(state) && Number(b.durationSec) > 0) {
            db.prepare('UPDATE calls SET duration_sec=? WHERE id=?').run(Number(b.durationSec), callId);
          }
        }
        const type = state === 'ringing' || state === 'incoming' ? 'incoming_call' : 'call.state';
        dispatchWebhook(type, { callId, number, state, roomId });
        return json(res, 200, { ok: true, callId });
      }
      if (b.type === 'DEVICE_STATUS') {
        db.prepare(`UPDATE rooms SET battery=?, network=?, sim_count=?, device_model=?, headset=?, dialer_role=?, info_at=? WHERE room_id=?`)
          .run(clampInt(b.battery, -1, -1, 100), str(b.network || '', 120), clampInt(b.simCount, 0, 0, 8),
            str(b.deviceModel || '', 120), str(b.headset || '', 120), b.dialerRole ? 1 : 0, now(), roomId);
        return json(res, 200, { ok: true });
      }
      if (b.type === 'DTMF') {
        const digit = str(b.digit || '', 4).replace(/[^0-9*#]/g, '').slice(0, 2);
        const ivr = sanitizeIvr(getSetting('ivr'));
        const opt = (ivr.options || []).find((o) => String(o.digit) === digit);
        const response = opt ? opt.response : '';
        const label = opt ? opt.label : '';
        const callId = Number(b.callId) || 0;
        const number = String(b.number || '').replace(/[^\d+]/g, '');
        db.prepare('INSERT INTO ivr_events (room_id,call_id,number,digit,label,response,created_at) VALUES (?,?,?,?,?,?,?)')
          .run(roomId, callId || null, number, digit, label, response, now());
        if (callId) {
          const c = db.prepare('SELECT digits FROM calls WHERE id=?').get(callId);
          if (c) db.prepare('UPDATE calls SET digits=?, updated_at=? WHERE id=?').run(((c.digits || '') + digit).slice(-12), now(), callId);
          const qi = db.prepare('SELECT id, digits FROM queue_items WHERE call_id=?').get(callId);
          if (qi) db.prepare('UPDATE queue_items SET digits=?, result=?, updated_at=? WHERE id=?')
            .run(((qi.digits || '') + digit).slice(-12), response || label || digit, now(), qi.id);
        }
        if (response && number) {
          const jobId = addJob(roomId, 'SEND_SMS', { number, message: response, simSlot: 1, kind: 'ivr' });
          db.prepare('INSERT INTO sms_log (room_id,number,message,direction,status,sim_slot,job_id,created_at) VALUES (?,?,?,?,?,?,?,?)')
            .run(roomId, number, response, 'out', 'sending', 1, jobId, now());
        }
        dispatchWebhook('ivr.digit', { callId, number, digit, label, response, action: opt?.action || '' });
        return json(res, 200, { ok: true, digit, label, response, action: opt?.action || '' });
      }
      return json(res, 200, { ok: true });
    }
    if (req.method === 'GET' && p === '/api/device/ping') return json(res, 200, { ok: true, roomId });
  }

  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, p);
  return json(res, 404, { error: 'not found' });
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    if (res.headersSent) { try { res.end(); } catch {} return; }
    json(res, err?.status || 500, { error: err?.message || 'server error' });
  });
});

server.listen(PORT, HOST, () => console.log(`Khan Sir's AI Bridge listening on http://${HOST}:${PORT} (db=${DB_PATH})`));
