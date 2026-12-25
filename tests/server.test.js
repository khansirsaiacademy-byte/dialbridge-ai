import { test, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'dialbridge-test-'));
const PORT = 3199;
let proc;
const base = `http://127.0.0.1:${PORT}`;
const j = async (path, opts = {}) => {
  const r = await fetch(base + path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  proc = spawn(process.execPath, ['src/server.js'], {
    cwd: join(import.meta.dirname, '..'),
    env: { ...process.env, PORT: String(PORT), DB_PATH: join(dir, 'test.db') },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(base + '/health'); if (r.ok) return; } catch {}
    await sleep(200);
  }
  throw new Error('server did not start');
});
after(async () => { proc?.kill(); await sleep(500); try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch {} });

test('health + pairing + device flow + bulk queue + ai fallback', async () => {
  assert.equal((await j('/health')).status, 200);

  const pair = await j('/api/pairing', { method: 'POST', body: '{}' });
  assert.equal(pair.status, 200);
  const { roomId, pairingCode } = pair.body;
  assert.ok(roomId && /^\d{6}$/.test(pairingCode));

  const bad = await j('/api/device/pair', { method: 'POST', body: JSON.stringify({ roomId, pairingCode: '000000' }) });
  assert.equal(bad.status, 403);

  const paired = await j('/api/device/pair', { method: 'POST', body: JSON.stringify({ roomId, pairingCode, deviceName: 'TestPhone' }) });
  assert.equal(paired.status, 200);
  const token = paired.body.token;
  const devH = { 'x-room-id': roomId, 'x-device-token': token };

  // single call -> device polls job -> reports result
  const call = await j('/api/calls', { method: 'POST', body: JSON.stringify({ roomId, number: '9876543210', simSlot: 2, aiMode: true, audioRoute: 'USB-C Audio' }) });
  assert.equal(call.status, 200);
  const jobs = await j(`/api/device/jobs?roomId=${roomId}&token=${token}`, { headers: devH });
  assert.equal(jobs.body.jobs.length, 1);
  assert.equal(jobs.body.jobs[0].type, 'CALL');
  assert.equal(jobs.body.jobs[0].payload.audioRoute, 'USB-C Audio');
  const done = await j('/api/device/result', { method: 'POST', headers: devH, body: JSON.stringify({ jobId: jobs.body.jobs[0].id, ok: true, callId: call.body.callId, status: 'completed', durationSec: 42 }) });
  assert.equal(done.status, 200);

  // bulk queue adds items (runner only dispatches when device polls recently; item stays waiting/done)
  const q = await j('/api/queue/bulk', { method: 'POST', body: JSON.stringify({ roomId, numbersText: '1111111111\n2222222222, Test', simSlot: 1, delaySec: 0 }) });
  assert.equal(q.body.added, 2);
  await sleep(2600); // let runner tick
  const qJobs = await j(`/api/device/jobs?roomId=${roomId}&token=${token}`, { headers: devH });
  assert.ok(qJobs.body.jobs.some((x) => x.type === 'CALL'), 'queue runner dispatched a CALL job');

  // sms
  const sms = await j('/api/sms', { method: 'POST', body: JSON.stringify({ roomId, number: '9999999999', message: 'hi' }) });
  assert.equal(sms.status, 200);

  // ai without key -> manual mode
  const ai = await j('/api/ai/reply', { method: 'POST', body: JSON.stringify({ transcript: 'hello kaise ho' }) });
  assert.equal(ai.body.mode, 'manual');

  // wrong device token -> 401
  const unauth = await j(`/api/device/jobs?roomId=${roomId}&token=wrong`, { headers: devH });
  assert.equal(unauth.status, 401);

  const st = await j('/api/status');
  assert.equal(st.body.rooms.length, 1);
  assert.ok(st.body.counts.queueTotal >= 2);
  assert.ok(st.body.counts.sms >= 1);
});

test('stt endpoint + stale-call watchdog unblocks queue', async () => {
  // STT status + content-type guard + missing-key error (no Groq key in test env)
  const sttStatus = await j('/api/stt/status');
  assert.equal(sttStatus.status, 200);
  assert.equal(sttStatus.body.model, 'whisper-large-v3-turbo');
  assert.equal(sttStatus.body.maxBytes, 8 * 1024 * 1024);
  const badType = await fetch(base + '/api/stt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(badType.status, 415);
  if (!sttStatus.body.available) {
    const noKey = await fetch(base + '/api/stt', { method: 'POST', headers: { 'Content-Type': 'audio/webm' }, body: Buffer.alloc(2048, 1) });
    assert.equal(noKey.status, 503);
    assert.match((await noKey.json()).error, /GROQ_API_KEY/);
  }

  // Drop waiting leftovers from earlier tests so this room's item is next in line.
  const preQueue = await j('/api/queue');
  for (const oldItem of preQueue.body.filter((x) => x.status === 'waiting')) {
    await j('/api/queue/' + oldItem.id, { method: 'DELETE' });
  }

  // Pair a fresh room, mark device online, start an AI call that never reports back.
  const pair = await j('/api/pairing', { method: 'POST', body: '{}' });
  const { roomId, pairingCode } = pair.body;
  const paired = await j('/api/device/pair', { method: 'POST', body: JSON.stringify({ roomId, pairingCode, deviceName: 'TestPhone3' }) });
  const token = paired.body.token;
  const devH = { 'x-room-id': roomId, 'x-device-token': token };
  await j(`/api/device/jobs?roomId=${roomId}&token=${token}`, { headers: devH });

  const stuck = await j('/api/calls', { method: 'POST', body: JSON.stringify({ roomId, number: '9123456789', simSlot: 2, source: 'ai', aiMode: true, ringTimeoutSec: 5 }) });
  assert.equal(stuck.status, 200);
  const stuckId = stuck.body.callId;

  // Queue item must wait behind the live call, then dispatch once the watchdog clears it.
  const q = await j('/api/queue/bulk', { method: 'POST', body: JSON.stringify({ roomId, numbersText: '9234567890, Waiting', simSlot: 2, delaySec: 0, ringTimeoutSec: 5, mode: 'ai' }) });
  assert.equal(q.body.added, 1);

  // Backdate the call so the 5s ring timeout + 12s grace is already past.
  const { DatabaseSync } = await import('node:sqlite');
  const tdb = new DatabaseSync(join(dir, 'test.db'));
  const old = Date.now() - 120_000;
  tdb.prepare('UPDATE calls SET created_at=?, updated_at=? WHERE id=?').run(old, old, stuckId);
  tdb.close();

  let swept = null;
  for (let i = 0; i < 16 && !swept; i++) {
    await sleep(500);
    const rows = await j(`/api/calls?roomId=${roomId}&limit=50`);
    const row = rows.body.find((c) => c.id === stuckId);
    if (row && ['failed', 'no_answer'].includes(row.status)) swept = row;
  }
  assert.ok(swept, 'watchdog moved stale calling call to a final status');
  assert.equal(swept.status, 'failed');

  let dispatched = null;
  for (let i = 0; i < 16 && !dispatched; i++) {
    await sleep(500);
    const rows = await j('/api/queue');
    const item = rows.body.find((x) => x.room_id === roomId && x.number === '9234567890');
    if (item && item.status === 'calling' && item.call_id && item.call_id !== stuckId) dispatched = item;
  }
  assert.ok(dispatched, 'queue resumed after watchdog cleared the stuck call');

  // Active call that never reports idle is auto-cut after max duration + grace.
  const activeCall = await j('/api/calls', { method: 'POST', body: JSON.stringify({ roomId, number: '9345678901', maxDurationSec: 15, source: 'ai', aiMode: true }) });
  const tdb2 = new DatabaseSync(join(dir, 'test.db'));
  const old2 = Date.now() - 120_000;
  tdb2.prepare("UPDATE calls SET status='active', created_at=?, updated_at=? WHERE id=?").run(old2, old2, activeCall.body.callId);
  tdb2.close();
  let cut = null;
  for (let i = 0; i < 16 && !cut; i++) {
    await sleep(500);
    const rows = await j(`/api/calls?roomId=${roomId}&limit=50`);
    const row = rows.body.find((c) => c.id === activeCall.body.callId);
    if (row && row.status === 'completed') cut = row;
  }
  assert.ok(cut, 'watchdog auto-cut stale active call');
  assert.ok(cut.duration_sec > 0 && cut.duration_sec <= 15);
});

test('settings, queue state, keypad, ivr, api v1, audio, device events', async () => {
  const pair = await j('/api/pairing', { method: 'POST', body: '{}' });
  const { roomId, pairingCode } = pair.body;
  const paired = await j('/api/device/pair', { method: 'POST', body: JSON.stringify({ roomId, pairingCode, deviceName: 'TestPhone2' }) });
  const token = paired.body.token;
  const devH = { 'x-room-id': roomId, 'x-device-token': token };

  // settings defaults + update
  const s0 = await j('/api/settings');
  assert.equal(s0.status, 200);
  assert.equal(s0.body.ai.voice, 'Hannah Female');
  assert.equal(s0.body.queue.state, 'running');
  assert.ok(Array.isArray(s0.body.ivr.options));
  const s1 = await j('/api/settings', { method: 'POST', body: JSON.stringify({
    ai: { voice: 'Aria Female', models: ['google/gemini-2.5-flash', 'openai/gpt-4o-mini', ''], latencyPreset: 'fast' },
    queue: { simSlot: 1, autoCutSec: 20, gapSec: 1 },
    sms: { delaySec: 6 },
    ivr: { greeting: 'Hi', options: [{ digit: '1', label: 'Courses', action: 'sms', response: 'Course info coming' }] },
    webhookUrl: '',
  }) });
  assert.equal(s1.status, 200);
  assert.equal(s1.body.settings.ai.voice, 'Aria Female');
  assert.equal(s1.body.settings.ai.models[0], 'google/gemini-2.5-flash');
  assert.equal(s1.body.settings.queue.autoCutSec, 20);
  assert.equal(s1.body.settings.sms.delaySec, 6);
  assert.equal(s1.body.settings.ivr.options[0].label, 'Courses');

  // keypad responses seeded + CRUD
  const kp0 = await j('/api/keypad-responses');
  assert.ok(kp0.body.length >= 3);
  const kpAdd = await j('/api/keypad-responses', { method: 'POST', body: JSON.stringify({ digit: '9', label: 'Other', response: 'Team will call' }) });
  assert.equal(kpAdd.status, 200);
  const kpDel = await j('/api/keypad-responses/' + kpAdd.body.item.id, { method: 'DELETE' });
  assert.equal(kpDel.status, 200);

  // audio upload + range fetch
  const wav = Buffer.from('RIFF0000WAVEfmt ').toString('base64');
  const up = await j('/api/audio', { method: 'POST', body: JSON.stringify({ filename: 'tone.wav', data: 'data:audio/wav;base64,' + wav }) });
  assert.equal(up.status, 200);
  assert.match(up.body.url, /^\/media\/q_/);
  const media = await fetch(base + up.body.url, { headers: { Range: 'bytes=0-3' } });
  assert.equal(media.status, 206);
  assert.equal(Buffer.from(await media.arrayBuffer()).toString(), 'RIFF');
  const preview = await j('/api/queue/bulk', { method: 'POST', body: JSON.stringify({ roomId, numbersText: '3333333333', mode: 'ai', autoCutSec: 15 }) });
  assert.equal(preview.body.added, 1);

  // queue state pause/resume + delete
  assert.equal((await j('/api/queue/state', { method: 'POST', body: JSON.stringify({ action: 'pause' }) })).body.state, 'paused');
  assert.equal((await j('/api/queue/state', { method: 'POST', body: JSON.stringify({ action: 'start' }) })).body.state, 'running');
  const qList = await j('/api/queue');
  const lastQ = qList.body.find((x) => x.number === '3333333333');
  assert.ok(lastQ);
  assert.equal((await j('/api/queue/' + lastQ.id, { method: 'DELETE' })).status, 200);
  assert.equal((await j('/api/queue/clear', { method: 'POST', body: JSON.stringify({ status: 'done' }) })).status, 200);

  // bulk SMS state + stop
  const bulk = await j('/api/sms/bulk', { method: 'POST', body: JSON.stringify({ roomId, numbersText: '4444444444, Ram\n5555555555, Sita', message: 'Hi {name}', simSlot: 2, delaySec: 1 }) });
  assert.equal(bulk.status, 200);
  assert.equal(bulk.body.added, 2);
  assert.equal((await j('/api/sms/state', { method: 'POST', body: JSON.stringify({ action: 'pause' }) })).body.state, 'paused');
  assert.equal((await j('/api/sms/state', { method: 'POST', body: JSON.stringify({ action: 'start' }) })).body.state, 'running');
  assert.equal((await j('/api/sms/state', { method: 'POST', body: JSON.stringify({ action: 'stop' }) })).body.state, 'stopped');
  const smsRows = await j('/api/sms?limit=500');
  assert.ok(smsRows.body.some((r) => r.batch_id === bulk.body.batchId));
  assert.ok(smsRows.body.some((r) => r.batch_id === bulk.body.batchId && r.message === 'Hi Ram'));

  // device events: status, dtmf -> ivr event + queued sms, call_state inbound, sms_received
  assert.equal((await j('/api/device/event', { method: 'POST', headers: devH, body: JSON.stringify({ type: 'DEVICE_STATUS', battery: 87, network: 'Wi-Fi', simCount: 2, deviceModel: 'TestPhone2', headset: 'Wired 3.5mm', dialerRole: true }) })).status, 200);
  const dtmf = await j('/api/device/event', { method: 'POST', headers: devH, body: JSON.stringify({ type: 'DTMF', digit: '1', number: '6666666666' }) });
  assert.equal(dtmf.body.response, 'Course info coming');
  assert.equal(dtmf.body.action, 'sms');
  const ivrEvents = await j('/api/ivr/events');
  assert.equal(ivrEvents.body[0].digit, '1');
  const inCall = await j('/api/device/event', { method: 'POST', headers: devH, body: JSON.stringify({ type: 'CALL_STATE', state: 'ringing', number: '7777777777' }) });
  assert.ok(inCall.body.callId > 0);
  assert.equal((await j('/api/device/event', { method: 'POST', headers: devH, body: JSON.stringify({ type: 'CALL_STATE', state: 'completed', callId: inCall.body.callId, number: '7777777777', durationSec: 12 }) })).status, 200);
  assert.equal((await j('/api/device/event', { method: 'POST', headers: devH, body: JSON.stringify({ type: 'SMS_RECEIVED', from: '8888888888', body: 'hello back' }) })).status, 200);

  const st = await j('/api/status');
  const room = st.body.rooms.find((r) => r.room_id === roomId);
  assert.equal(room.battery, 87);
  assert.equal(room.network, 'Wi-Fi');
  assert.equal(room.sim_count, 2);
  assert.equal(room.dialer_role, 1);
  assert.ok(st.body.counts.aiCalls >= 0);

  // transcripts by callId ascending
  await j('/api/transcripts', { method: 'POST', body: JSON.stringify({ callId: 999, roomId, speaker: 'caller', text: 'first' }) });
  await j('/api/transcripts', { method: 'POST', body: JSON.stringify({ callId: 999, roomId, speaker: 'ai', text: 'second' }) });
  const tr = await j('/api/transcripts?callId=999');
  assert.equal(tr.body[0].text, 'first');
  assert.equal(tr.body[1].text, 'second');

  // API keys + v1 endpoints
  const key = await j('/api/keys', { method: 'POST', body: JSON.stringify({ name: 'CRM' }) });
  assert.equal(key.status, 200);
  assert.match(key.body.key.key, /^ksb_live_/);
  const bearer = { Authorization: 'Bearer ' + key.body.key.key };
  assert.equal((await j('/api/v1/status')).status, 401);
  assert.equal((await j('/api/v1/status', { headers: bearer })).status, 200);
  const apiCall = await j('/api/v1/calls', { method: 'POST', headers: bearer, body: JSON.stringify({ number: '+919000000001', simSlot: 1 }) });
  assert.equal(apiCall.status, 200);
  assert.ok(apiCall.body.callId > 0);
  const apiEnd = await j('/api/v1/calls/end', { method: 'POST', headers: bearer, body: JSON.stringify({ callId: apiCall.body.callId }) });
  assert.equal(apiEnd.status, 200);
  const apiSms = await j('/api/v1/sms/send', { method: 'POST', headers: bearer, body: JSON.stringify({ numbers: ['9000000001', '9000000002'], message: 'API hi' }) });
  assert.equal(apiSms.status, 200);
  assert.equal(apiSms.body.accepted, 2);
  const tooMany = Array.from({ length: 101 }, (_, i) => '9000000' + String(i).padStart(4, '0'));
  assert.equal((await j('/api/v1/sms/send', { method: 'POST', headers: bearer, body: JSON.stringify({ numbers: tooMany, message: 'x' }) })).status, 400);
  assert.equal((await j('/api/keys/' + key.body.key.id, { method: 'DELETE' })).status, 200);
  assert.equal((await j('/api/v1/status', { headers: bearer })).status, 401);

  // webhook test without url -> 400
  assert.equal((await j('/api/webhook/test', { method: 'POST', body: '{}' })).status, 400);
  // default room resolution still returns latest
  const st2 = await j('/api/status');
  assert.ok(st2.body.rooms.length >= 2);
});
