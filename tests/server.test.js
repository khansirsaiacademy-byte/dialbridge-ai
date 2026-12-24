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
  const call = await j('/api/calls', { method: 'POST', body: JSON.stringify({ roomId, number: '9876543210', simSlot: 2 }) });
  assert.equal(call.status, 200);
  const jobs = await j(`/api/device/jobs?roomId=${roomId}&token=${token}`, { headers: devH });
  assert.equal(jobs.body.jobs.length, 1);
  assert.equal(jobs.body.jobs[0].type, 'CALL');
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
});
