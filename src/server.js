// Khan Sir's AI Academy — Khan Sir's AI Bridge server.
// Zero npm dependencies: node:http + node:sqlite (Node >= 22.5).
// The Android agent long-polls for jobs (NAT friendly, works behind HTTPS on Coolify).
import http from 'node:http';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname } from 'node:path';
import crypto from 'node:crypto';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || '';
const AI_MODEL = process.env.AI_MODEL || 'openai/gpt-4o-mini';
const DB_PATH = process.env.DB_PATH || join(ROOT, 'data', 'dialbridge.db');
mkdirSync(dirname(DB_PATH), { recursive: true });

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
`);

const now = () => Date.now();
const rid = (n) => crypto.randomBytes(n).toString('hex');
const isAdmin = (req) => !ADMIN_TOKEN || req.headers['x-admin-token'] === ADMIN_TOKEN;

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1_000_000) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); } });
  });
}
const logCall = (id, status) => db.prepare('UPDATE calls SET status=?, updated_at=? WHERE id=?').run(status, now(), id);
function addJob(roomId, type, payload, callId = null) {
  const info = db.prepare('INSERT INTO jobs (room_id,type,payload,call_id,created_at,updated_at) VALUES (?,?,?,?,?,?)')
    .run(roomId, type, JSON.stringify(payload), callId, now(), now());
  return Number(info.lastInsertRowid);
}
function roomOnline(room) { return room && (now() - room.last_seen < 45_000); }

// ---- Bulk queue runner: dispatch next waiting number when device is idle ----
let lastDispatchAt = 0;
function queueRunner() {
  const item = db.prepare("SELECT * FROM queue_items WHERE status='waiting' ORDER BY id LIMIT 1").get();
  if (!item) return;
  const room = db.prepare('SELECT * FROM rooms WHERE room_id=?').get(item.room_id);
  if (!roomOnline(room)) return;
  const active = db.prepare("SELECT id FROM calls WHERE room_id=? AND status IN ('calling','active') LIMIT 1").get(item.room_id);
  if (active) return;
  if (now() - lastDispatchAt < (item.delay_sec || 5) * 1000) return;
  lastDispatchAt = now();
  const call = db.prepare('INSERT INTO calls (room_id,number,name,sim_slot,status,source,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(item.room_id, item.number, item.name, item.sim_slot, 'calling', 'bulk', now(), now());
  const callId = Number(call.lastInsertRowid);
  addJob(item.room_id, 'CALL', { number: item.number, name: item.name, simSlot: item.sim_slot, ringTimeoutSec: item.ring_timeout_sec, maxDurationSec: item.max_duration_sec, callId }, callId);
  db.prepare("UPDATE queue_items SET status='calling', call_id=?, updated_at=? WHERE id=?").run(callId, now(), item.id);
}
setInterval(queueRunner, 2000).unref?.();

// ---- AI reply (OpenRouter) ----
async function aiReply({ transcript, history = [], systemPrompt = '', greeting = '' }) {
  if (!OPENROUTER_API_KEY) return { mode: 'manual', reply: '' };
  const sys = systemPrompt || 'You are the AI voice agent of Khan Sir\'s AI Bridge (Khan Sir\'s AI Academy). Speak Hinglish (Hindi in Roman script mixed with English) unless the caller uses another language. Keep replies short: 1-2 sentences, natural for a phone call. Never promise prices or bookings you are unsure of; say the team will call back. Mention Khan Sir\'s AI Academy courses and admission when relevant.';
  const messages = [{ role: 'system', content: sys }];
  if (greeting) messages.push({ role: 'assistant', content: greeting });
  for (const h of history.slice(-20)) messages.push({ role: h.speaker === 'caller' ? 'user' : 'assistant', content: h.text });
  messages.push({ role: 'user', content: transcript });
  const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${OPENROUTER_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: AI_MODEL, messages, max_tokens: 200, temperature: 0.7 }),
  });
  if (!r.ok) return { mode: 'error', reply: '', detail: `OpenRouter ${r.status}` };
  const j = await r.json();
  return { mode: 'openrouter', model: AI_MODEL, reply: (j?.choices?.[0]?.message?.content || '').trim() };
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.json': 'application/json' };
function serveStatic(req, res, urlPath) {
  const file = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const full = join(ROOT, 'public', file);
  if (!full.startsWith(join(ROOT, 'public')) || !existsSync(full)) return json(res, 404, { error: 'not found' });
  const body = readFileSync(full);
  res.writeHead(200, { 'Content-Type': MIME[extname(full)] || 'application/octet-stream', 'Content-Length': body.length });
  res.end(req.method === 'HEAD' ? undefined : body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  if (p === '/health') return json(res, 200, { ok: true, service: 'khansai-ai-bridge', time: new Date().toISOString() });

  // ---- Dashboard API (admin) ----
  if (p.startsWith('/api/') && !p.startsWith('/api/device/')) {
    if (!isAdmin(req)) return json(res, 401, { error: 'admin token required (set ADMIN_TOKEN)' });
  }

  if (req.method === 'GET' && p === '/api/status') {
    const rooms = db.prepare('SELECT room_id, device_name, paired, last_seen FROM rooms').all();
    const counts = {
      calls: db.prepare('SELECT COUNT(*) c FROM calls').get().c,
      waiting: db.prepare("SELECT COUNT(*) c FROM queue_items WHERE status='waiting'").get().c,
      sms: db.prepare('SELECT COUNT(*) c FROM sms_log').get().c,
    };
    return json(res, 200, {
      serverUrl: process.env.PUBLIC_URL || `http://${req.headers.host}`,
      ai: { mode: OPENROUTER_API_KEY ? 'openrouter' : 'manual', model: AI_MODEL },
      rooms: rooms.map(r => ({ ...r, online: roomOnline(r) })), counts,
    });
  }

  if (req.method === 'POST' && p === '/api/pairing') {
    const roomId = rid(4);
    const code = String(Math.floor(100000 + Math.random() * 900000));
    const exp = now() + 10 * 60 * 1000;
    db.prepare('INSERT INTO rooms (room_id,device_token,pairing_code,pairing_expires,created_at) VALUES (?,?,?,?,?)')
      .run(roomId, '', code, exp, now());
    return json(res, 200, { roomId, pairingCode: code, expiresAt: exp, serverUrl: process.env.PUBLIC_URL || `http://${req.headers.host}` });
  }

  if (req.method === 'POST' && p === '/api/calls') {
    const b = await readBody(req);
    const room = db.prepare('SELECT * FROM rooms WHERE room_id=?').get(b.roomId);
    if (!room) return json(res, 404, { error: 'room not found — create pairing first' });
    const info = db.prepare('INSERT INTO calls (room_id,number,name,sim_slot,status,source,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(b.roomId, String(b.number || ''), b.name || '', Number(b.simSlot || 1), 'calling', 'single', now(), now());
    const callId = Number(info.lastInsertRowid);
    const jobId = addJob(b.roomId, 'CALL', { number: String(b.number), name: b.name || '', simSlot: Number(b.simSlot || 1), callId }, callId);
    return json(res, 200, { ok: true, callId, jobId });
  }

  if (req.method === 'POST' && p === '/api/calls/end') {
    const b = await readBody(req);
    addJob(b.roomId, 'END_CALL', {});
    if (b.callId) logCall(Number(b.callId), 'ended');
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && p === '/api/sms') {
    const b = await readBody(req);
    const jobId = addJob(b.roomId, 'SEND_SMS', { number: String(b.number), message: String(b.message || '') });
    db.prepare('INSERT INTO sms_log (room_id,number,message,direction,status,created_at) VALUES (?,?,?,?,?,?)')
      .run(b.roomId, String(b.number), String(b.message || ''), 'out', 'pending', now());
    return json(res, 200, { ok: true, jobId });
  }

  if (req.method === 'POST' && p === '/api/queue/bulk') {
    const b = await readBody(req);
    const lines = String(b.numbersText || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const ins = db.prepare('INSERT INTO queue_items (room_id,number,name,sim_slot,delay_sec,ring_timeout_sec,max_duration_sec,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)');
    let added = 0;
    for (const line of lines) {
      const [number, ...rest] = line.split(/[\t,]/).map(s => s.trim());
      if (!number) continue;
      ins.run(b.roomId, number, rest.join(' ').trim(), Number(b.simSlot || 2), Number(b.delaySec ?? 5), Number(b.ringTimeoutSec ?? 35), Number(b.maxDurationSec ?? 180), now(), now());
      added++;
    }
    return json(res, 200, { ok: true, added });
  }

  if (req.method === 'GET' && p === '/api/calls') return json(res, 200, db.prepare('SELECT * FROM calls ORDER BY id DESC LIMIT 200').all());
  if (req.method === 'GET' && p === '/api/queue') return json(res, 200, db.prepare('SELECT * FROM queue_items ORDER BY id DESC LIMIT 500').all());
  if (req.method === 'GET' && p === '/api/sms') return json(res, 200, db.prepare('SELECT * FROM sms_log ORDER BY id DESC LIMIT 200').all());
  if (req.method === 'GET' && p === '/api/transcripts') return json(res, 200, db.prepare('SELECT * FROM transcripts ORDER BY id DESC LIMIT 200').all());

  if (req.method === 'POST' && p === '/api/transcripts') {
    const b = await readBody(req);
    db.prepare('INSERT INTO transcripts (call_id,room_id,speaker,text,created_at) VALUES (?,?,?,?,?)')
      .run(b.callId || null, b.roomId || null, b.speaker || 'caller', String(b.text || ''), now());
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && p === '/api/ai/reply') {
    const b = await readBody(req);
    try {
      const out = await aiReply(b);
      if (b.callId && out.reply) db.prepare('INSERT INTO transcripts (call_id,room_id,speaker,text,created_at) VALUES (?,?,?,?,?)')
        .run(b.callId, b.roomId || null, 'ai', out.reply, now());
      return json(res, 200, out);
    } catch (e) { return json(res, 200, { mode: 'error', reply: '', detail: String(e.message || e) }); }
  }

  // ---- Device API (Android agent) ----
  if (req.method === 'POST' && p === '/api/device/pair') {
    const b = await readBody(req);
    const room = db.prepare('SELECT * FROM rooms WHERE room_id=?').get(String(b.roomId || ''));
    if (!room || room.pairing_code !== String(b.pairingCode || '') || room.pairing_expires < now())
      return json(res, 403, { error: 'invalid or expired pairing code' });
    const token = rid(24);
    db.prepare('UPDATE rooms SET device_token=?, device_name=?, paired=1, last_seen=? WHERE room_id=?')
      .run(token, b.deviceName || 'Android phone', now(), room.room_id);
    return json(res, 200, { ok: true, roomId: room.room_id, token });
  }

  if (p.startsWith('/api/device/')) {
    const roomId = url.searchParams.get('roomId') || req.headers['x-room-id'];
    const token = url.searchParams.get('token') || req.headers['x-device-token'];
    const room = roomId ? db.prepare('SELECT * FROM rooms WHERE room_id=?').get(roomId) : null;
    if (!room || !room.device_token || room.device_token !== token) return json(res, 401, { error: 'device token invalid' });
    db.prepare('UPDATE rooms SET last_seen=? WHERE room_id=?').run(now(), roomId);

    if (req.method === 'GET' && p === '/api/device/jobs') {
      const jobs = db.prepare("SELECT * FROM jobs WHERE room_id=? AND status='pending' ORDER BY id LIMIT 10").all(roomId)
        .map(j => ({ id: j.id, type: j.type, payload: JSON.parse(j.payload), callId: j.call_id }));
      if (jobs.length) db.prepare("UPDATE jobs SET status='delivered', updated_at=? WHERE room_id=? AND status='pending'").run(now(), roomId);
      return json(res, 200, { jobs });
    }
    if (req.method === 'POST' && p === '/api/device/result') {
      const b = await readBody(req);
      db.prepare('UPDATE jobs SET status=?, result=?, updated_at=? WHERE id=?')
        .run(b.ok ? 'done' : 'failed', String(b.detail || ''), now(), Number(b.jobId));
      if (b.callId) {
        logCall(Number(b.callId), b.status || (b.ok ? 'completed' : 'failed'));
        db.prepare("UPDATE queue_items SET status=?, updated_at=? WHERE call_id=?").run(b.ok ? 'done' : 'failed', now(), Number(b.callId));
        if (b.durationSec) db.prepare('UPDATE calls SET duration_sec=? WHERE id=?').run(Number(b.durationSec), Number(b.callId));
      }
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/device/event') {
      const b = await readBody(req);
      if (b.type === 'SMS_RECEIVED') db.prepare('INSERT INTO sms_log (room_id,number,message,direction,status,created_at) VALUES (?,?,?,?,?,?)')
        .run(roomId, String(b.from || ''), String(b.body || ''), 'in', 'received', now());
      if (b.callId && b.state) logCall(Number(b.callId), b.state);
      return json(res, 200, { ok: true });
    }
    if (req.method === 'GET' && p === '/api/device/ping') return json(res, 200, { ok: true, roomId });
  }

  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, p);
  return json(res, 404, { error: 'not found' });
});

server.listen(PORT, HOST, () => console.log(`Khan Sir's AI Bridge listening on http://${HOST}:${PORT} (db=${DB_PATH})`));
