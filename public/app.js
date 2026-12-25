const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

let currentRoom = localStorage.getItem('db_room') || '';
let history = [];
try { history = JSON.parse(localStorage.getItem('db_history') || '[]'); } catch { history = []; }
let lastCallId = Number(localStorage.getItem('db_ai_call') || 0) || null;
let activeAiCallId = lastCallId;
let lastTranscriptKey = '';

let settings = null;
let lastStatus = null;
let cachedCalls = [];
let cachedQueue = [];
let cachedSms = [];
let cachedKeys = [];
let cachedKeypad = [];
let latencyPreset = 'balanced';
let toastTimer = null;
let audioState = { q: { input: '', output: '' }, a: { input: '', output: '' } };
const queueTimers = new Map();
let activeQueueAudio = null;
let micTest = null;
let testToneCtx = null;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const tok = () => ($('#adminToken')?.value || localStorage.getItem('db_admin') || '');
const fmtTime = (ts) => {
  if (!ts) return '—';
  const d = new Date(ts);
  return d.toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
};
const fmtDur = (sec) => {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
function toast(msg, ms = 3400) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}
function downloadFile(name, content, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}
const csvCell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
function toCsv(headers, rows) {
  return [headers.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\r\n');
}
function parseContactsClient(text) {
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    let line = raw.trim();
    if (!line) continue;
    line = line.replace(/^\uFEFF/, '').replace(/^"+|"+$/g, '');
    const parts = line.split(/[\t,;]/).map((s) => s.trim().replace(/^["']|["']$/g, ''));
    let number = (parts[0] || '').replace(/[^\d+]/g, '');
    if (!number) continue;
    if (out.length === 0 && /^(number|phone|mobile|contact|recipient)$/i.test(parts[0])) continue;
    out.push({ number, name: parts.slice(1).filter(Boolean).join(' ').slice(0, 80) });
  }
  return out;
}
function readFileDataUrl(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => reject(r.error || new Error('file read failed'));
    r.readAsDataURL(file);
  });
}
async function readFileText(file) {
  if (file.text) return file.text();
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => reject(r.error || new Error('file read failed'));
    r.readAsText(file);
  });
}

async function api(path, opts = {}) {
  const r = await fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', 'x-admin-token': tok(), ...(opts.headers || {}) },
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
  return j;
}

// ---------- navigation ----------
function switchTab(tab) {
  $$('nav button').forEach((x) => x.classList.toggle('active', x.dataset.tab === tab));
  $$('.panel').forEach((p) => { p.hidden = p.id !== 'tab-' + tab; });
  refresh();
}
$$('nav button').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));

function setAiView(view) {
  const single = view === 'single';
  $('#aiSingleView').hidden = !single;
  $('#aiBulkView').hidden = single;
  $('#aiTabSingle').classList.toggle('active', single);
  $('#aiTabBulk').classList.toggle('active', !single);
  if (!single) renderAiBulkSummary();
}
$('#aiTabSingle')?.addEventListener('click', () => setAiView('single'));
$('#aiTabBulk')?.addEventListener('click', () => setAiView('bulk'));

function setSmsView(view) {
  const single = view === 'single';
  $('#smsSingleView').hidden = !single;
  $('#smsBulkView').hidden = single;
  $('#smsTabSingle').classList.toggle('active', single);
  $('#smsTabBulk').classList.toggle('active', !single);
}
$('#smsTabSingle')?.addEventListener('click', () => setSmsView('single'));
$('#smsTabBulk')?.addEventListener('click', () => setSmsView('bulk'));

// ---------- admin token ----------
$('#adminToken').value = localStorage.getItem('db_admin') || '';
const onToken = (e) => { localStorage.setItem('db_admin', e.target.value); };
$('#adminToken').addEventListener('change', (e) => { onToken(e); refresh(); });
$('#adminToken').addEventListener('input', (e) => { onToken(e); refresh(); });

// ---------- pairing ----------
async function createPairing() {
  try {
    const j = await api('/api/pairing', { method: 'POST', body: '{}' });
    currentRoom = j.roomId;
    localStorage.setItem('db_room', currentRoom);
    $('#pairBox').hidden = false;
    $('#srvUrl').textContent = j.serverUrl;
    $('#roomId').textContent = j.roomId;
    $('#pairCode').textContent = j.pairingCode;
    if ($('#apkPairBox')) {
      $('#apkPairBox').hidden = false;
      $('#apkSrvUrl').textContent = j.serverUrl;
      $('#apkRoomId').textContent = j.roomId;
      $('#apkPairCode').textContent = j.pairingCode;
    }
    toast('Pairing code ban gaya: ' + j.pairingCode + ' (10 min valid)');
    refresh();
  } catch (e) { toast('Error: ' + e.message); }
}
$('#pairBtn')?.addEventListener('click', createPairing);
$('#apkPairBtn')?.addEventListener('click', createPairing);
$('#sidePairBtn')?.addEventListener('click', async () => { switchTab('dialer'); await createPairing(); });
$('#adminPairBtn')?.addEventListener('click', async () => { switchTab('dialer'); await createPairing(); });
$('#phoneTesterBtn')?.addEventListener('click', () => { switchTab('admin'); setTimeout(runPhoneTest, 450); });
$('#phoneTesterRun')?.addEventListener('click', runPhoneTest);
$('#adminRefresh')?.addEventListener('click', refresh);

function useRoom(id) {
  currentRoom = id;
  localStorage.setItem('db_room', id);
  toast('Room set: ' + id);
  refresh();
}
$('#rooms')?.addEventListener('click', (e) => {
  const b = e.target.closest('[data-room]');
  if (b) useRoom(b.dataset.room);
});

function renderRooms(rooms) {
  const el = $('#rooms');
  if (!el) return;
  if (!rooms.length) { el.innerHTML = '<p class="hint">Abhi koi room nahi — Create pairing code dabayein.</p>'; return; }
  el.innerHTML = rooms.map((r) => `
    <div class="room-row">
      <div><b>Room ${esc(r.room_id)}</b> ${r.online ? '🟢 online' : '⚪ offline'} · paired: ${r.paired ? 'yes' : 'no'}
        ${currentRoom === r.room_id ? ' <span class="pill">current</span>' : ''}
        <br><small class="hint">${esc(r.device_name || r.device_model || 'Device')}${r.battery >= 0 ? ' · ' + esc(r.battery) + '%' : ''}${r.sim_count ? ' · SIM ' + esc(r.sim_count) : ''}${r.network ? ' · ' + esc(r.network) : ''}</small>
      </div>
      <button class="small" data-room="${esc(r.room_id)}">Use this room</button>
    </div>`).join('');
}

function ensureRoom() {
  if (!currentRoom && lastStatus?.rooms?.[0]) {
    currentRoom = lastStatus.rooms[0].room_id;
    localStorage.setItem('db_room', currentRoom);
  }
  if (!currentRoom) { toast('Pehle pairing code banao — Dialer / Android APK tab se'); return false; }
  return true;
}

// ---------- settings ----------
async function loadSettings(force = false) {
  if (settings && !force) return settings;
  const s = await api('/api/settings');
  settings = s;
  populateSettings(s);
  return settings;
}
function populateSettings(s) {
  const ai = s.ai || {};
  const q = s.queue || {};
  if ($('#aiGreeting')) $('#aiGreeting').value = ai.openingGreeting || '';
  if ($('#aiPrompt')) $('#aiPrompt').value = ai.persona || '';
  if ($('#aiVoice')) $('#aiVoice').value = ai.voice || 'Hannah Female';
  if ($('#aiVoice')) { if (!Array.from($('#aiVoice').options).some((o) => o.value === ai.voice)) { const o = document.createElement('option'); o.textContent = ai.voice; $('#aiVoice').appendChild(o); $('#aiVoice').value = ai.voice; } }
  if ($('#aiAudioRoute')) $('#aiAudioRoute').value = ai.audioRoute || 'Phone Speaker';
  if ($('#aiRouteMirror')) $('#aiRouteMirror').value = ai.audioRoute || 'Phone Speaker';
  if ($('#aiVoiceLanguage')) $('#aiVoiceLanguage').value = ai.language || 'Auto / Hinglish';
  if ($('#aiCallLanguage')) $('#aiCallLanguage').value = ai.language || 'Auto / Hinglish';
  if ($('#aiCallMaxDuration')) $('#aiCallMaxDuration').value = ai.maxDurationSec || 180;
  if ($('#aiSttModel')) $('#aiSttModel').value = ai.sttModel || 'Fish Transcribe 2 Pro';
  if ($('#aiTtsModel')) $('#aiTtsModel').value = ai.ttsModel || 'Fish Audio S3 Pro';
  const models = ai.models || [];
  if ($('#aiModelPrimary')) $('#aiModelPrimary').value = models[0] || '';
  if ($('#aiModelFallback1')) $('#aiModelFallback1').value = models[1] || '';
  if ($('#aiModelFallback2')) $('#aiModelFallback2').value = models[2] || '';
  setLatency(ai.latencyPreset || 'balanced', false);

  if ($('#queueReady')) $('#queueReady').checked = q.ready !== false;
  if ($('#qSim')) $('#qSim').value = String(q.simSlot === 1 ? 1 : 2);
  if ($('#qAudioRoute')) $('#qAudioRoute').value = q.audioRoute || 'Phone Speaker';
  if ($('#qPlayDelay')) $('#qPlayDelay').value = q.playDelaySec ?? 1;
  if ($('#qAutoCut')) $('#qAutoCut').value = q.autoCutSec ?? 35;
  if ($('#qRing')) $('#qRing').value = q.ringTimeoutSec ?? 30;
  if ($('#qDelay')) $('#qDelay').value = q.gapSec ?? 5;
  updateAudioUI(q.audioUrl || '', q.audioName || '');

  if ($('#smsBulkDelay')) $('#smsBulkDelay').value = s.sms?.delaySec ?? 4;
  if ($('#ivrEnabled')) $('#ivrEnabled').checked = s.ivr?.enabled !== false;
  if ($('#ivrGreeting')) $('#ivrGreeting').value = s.ivr?.greeting || '';
  for (const row of $$('#ivrOptions .ivr-row')) {
    const opt = (s.ivr?.options || []).find((o) => String(o.digit) === row.dataset.digit) || { label: '', action: 'sms', response: '' };
    row.querySelector('[data-field="label"]').value = opt.label || '';
    row.querySelector('[data-field="action"]').value = opt.action || 'sms';
    row.querySelector('[data-field="response"]').value = opt.response || '';
  }
  if ($('#webhookUrl')) $('#webhookUrl').value = s.webhookUrl || '';
  updateSmsCounts();
}
function setLatency(preset, persist = true) {
  latencyPreset = ['fast', 'balanced', 'relaxed'].includes(preset) ? preset : 'balanced';
  const msMap = { fast: 380, balanced: 520, relaxed: 780 };
  $$('.latency-btn').forEach((b) => b.classList.toggle('active', b.dataset.preset === latencyPreset));
  if ($('#latencyValue')) $('#latencyValue').textContent = (msMap[latencyPreset] || 520) + 'ms';
  if (persist && settings?.ai) settings.ai.latencyPreset = latencyPreset;
}
$$('.latency-btn').forEach((b) => b.addEventListener('click', () => setLatency(b.dataset.preset)));

// ---------- dialer quick call ----------
$('#callBtn')?.addEventListener('click', async () => {
  if (!ensureRoom()) return;
  const number = $('#callNumber').value.trim();
  if (!number) return toast('Phone number daalein');
  try {
    const j = await api('/api/calls', { method: 'POST', body: JSON.stringify({
      roomId: currentRoom, number, name: $('#callName').value.trim(), simSlot: Number($('#callSim').value),
      language: $('#callLanguage')?.value || 'Auto / Hinglish', maxDurationSec: Number($('#callMaxDuration')?.value || 180),
    }) });
    lastCallId = j.callId;
    toast('Call bhej di gayi hai phone ko (callId ' + j.callId + ')');
    refresh();
  } catch (e) { toast('Error: ' + e.message); }
});
$('#endBtn')?.addEventListener('click', async () => {
  if (!ensureRoom()) return;
  try {
    await api('/api/calls/end', { method: 'POST', body: JSON.stringify({ roomId: currentRoom, callId: lastCallId }) });
    toast('End-call command bheja gaya');
    refresh();
  } catch (e) { toast('Error: ' + e.message); }
});

// ---------- queue settings + audio ----------
function updateAudioUI(url, name) {
  if ($('#queueAudioName')) $('#queueAudioName').textContent = name || 'No audio selected';
  const audio = $('#queueAudioPreview');
  if (audio) {
    if (url) {
      if (audio.getAttribute('src') !== url) audio.src = url;
      audio.hidden = false;
    } else {
      audio.removeAttribute('src');
      try { audio.load(); } catch {}
      audio.hidden = true;
    }
  }
  if ($('#queueAudioHint')) $('#queueAudioHint').textContent = url ? `Ready · ${name || 'audio'}` : 'MP3 / WAV / OGG · max 8 MB';
}
async function saveQueueSettings(show = true) {
  const existing = settings?.queue || {};
  const queue = {
    audioUrl: existing.audioUrl || '',
    audioName: existing.audioName || '',
    ready: $('#queueReady')?.checked !== false,
    simSlot: Number($('#qSim')?.value || 2),
    audioRoute: $('#qAudioRoute')?.value || 'Phone Speaker',
    playDelaySec: Number($('#qPlayDelay')?.value ?? 1),
    autoCutSec: Number($('#qAutoCut')?.value ?? 35),
    ringTimeoutSec: Number($('#qRing')?.value ?? 30),
    gapSec: Number($('#qDelay')?.value ?? 5),
    state: existing.state || 'running',
  };
  try {
    const j = await api('/api/settings', { method: 'POST', body: JSON.stringify({ queue }) });
    settings = j.settings;
    if (show) toast('Queue settings saved');
  } catch (e) { toast('Error: ' + e.message); }
  return queue;
}
$('#queueSettingsSave')?.addEventListener('click', () => saveQueueSettings(true));
$('#queueReady')?.addEventListener('change', () => saveQueueSettings(false));
$('#queueAudioFile')?.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  if (file.size > 8 * 1024 * 1024) { toast('Audio 8 MB se bada hai'); e.target.value = ''; return; }
  try {
    await loadSettings();
    toast('Audio upload ho raha hai…');
    const data = await readFileDataUrl(file);
    const j = await api('/api/audio', { method: 'POST', body: JSON.stringify({ filename: file.name, data }) });
    settings = settings || { queue: {} };
    settings.queue = { ...(settings.queue || {}), audioUrl: j.url, audioName: j.name };
    updateAudioUI(j.url, j.name);
    await saveQueueSettings(false);
    toast('Audio uploaded: ' + j.name);
  } catch (err) { toast('Audio upload fail: ' + err.message); }
  e.target.value = '';
});
$('#queueAudioClear')?.addEventListener('click', async () => {
  await loadSettings();
  if (settings?.queue) { settings.queue.audioUrl = ''; settings.queue.audioName = ''; }
  updateAudioUI('', '');
  await saveQueueSettings(false);
  toast('Audio hataya gaya');
});
$('#queueAudioPreview')?.addEventListener('play', () => {
  const out = audioState.q.output;
  const audio = $('#queueAudioPreview');
  if (out && typeof audio.setSinkId === 'function') audio.setSinkId(out).catch(() => {});
});

function renderQueue(items, qstate) {
  cachedQueue = items || [];
  const waiting = cachedQueue.filter((i) => i.status === 'waiting').length;
  const calling = cachedQueue.filter((i) => i.status === 'calling').length;
  const done = cachedQueue.filter((i) => i.status === 'done').length;
  const failed = cachedQueue.filter((i) => i.status === 'failed').length;
  const total = cachedQueue.length;
  if ($('#queueProgress')) $('#queueProgress').textContent = `${done + failed} completed · ${waiting} pending (${total} total)`;
  if ($('#queueStatePill')) $('#queueStatePill').textContent = qstate || 'running';
  const el = $('#queueList');
  if (!el) return;
  if (!cachedQueue.length) { el.innerHTML = '<p class="hint">Queue khali hai — upar numbers add karein.</p>'; return; }
  const rows = cachedQueue.map((it) => `
    <tr>
      <td><input type="checkbox" data-qcheck="${it.id}"></td>
      <td>${it.id}</td>
      <td>${esc(it.number)}</td>
      <td>${esc(it.name || '—')}</td>
      <td><span class="pill">${esc(it.status)}</span>${it.mode === 'ai' ? ' <span class="pill">AI</span>' : ''}
        <br><small class="hint">SIM ${esc(it.sim_slot)} · ${fmtDur(it.duration_sec || 0)}</small></td>
      <td>${it.status === 'waiting' ? '—' : it.status === 'calling' ? 'Dialing…' : esc(it.call_status || it.status)}</td>
      <td>${it.status === 'waiting' ? '—' : fmtDur(it.duration_sec || 0)}</td>
      <td>${esc(it.result || it.digits || '—')}</td>
      <td><button class="small" data-qdel="${it.id}">🗑 Remove</button></td>
    </tr>`).join('');
  el.innerHTML = `<table><tr><th></th><th>#</th><th>Number</th><th>Name</th><th>Status</th><th>Button</th><th>Duration</th><th>Result</th><th></th></tr>${rows}</table>`;
  if (calling && !done && !failed && !waiting) { /* queue running */ }
}
$('#queueList')?.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-qdel]');
  if (!b) return;
  try { await api('/api/queue/' + b.dataset.qdel, { method: 'DELETE' }); toast('Queue row removed'); refresh(); }
  catch (err) { toast('Error: ' + err.message); }
});
async function setQueueState(action) {
  try {
    const j = await api('/api/queue/state', { method: 'POST', body: JSON.stringify({ action }) });
    if (settings?.queue) settings.queue.state = j.state;
    if (action === 'stop' || action === 'pause') clearQueueTimers();
    toast('Queue: ' + j.state);
    refresh();
  } catch (e) { toast('Error: ' + e.message); }
}
$('#queueStart')?.addEventListener('click', () => setQueueState('start'));
$('#queuePause')?.addEventListener('click', () => setQueueState('pause'));
$('#queueStop')?.addEventListener('click', () => setQueueState('stop'));

$('#queueImportFile')?.addEventListener('change', async (e) => {
  const f = e.target.files?.[0];
  if (!f) return;
  try {
    const text = await readFileText(f);
    const ta = $('#queueNumbers');
    ta.value = ta.value.trim() ? ta.value.trim() + '\n' + text.trim() : text.trim();
    toast('Imported: ' + f.name);
  } catch (err) { toast('Import fail: ' + err.message); }
  e.target.value = '';
});
async function addToQueue() {
  if (!ensureRoom()) return;
  const text = $('#queueNumbers').value;
  if (!parseContactsClient(text).length) return toast('Numbers paste karein');
  await loadSettings();
  await saveQueueSettings(false);
  try {
    const j = await api('/api/queue/bulk', { method: 'POST', body: JSON.stringify({
      roomId: currentRoom, numbersText: text, simSlot: Number($('#qSim').value),
      delaySec: Number($('#qDelay').value), ringTimeoutSec: Number($('#qRing').value),
      maxDurationSec: Number($('#qMax').value), autoCutSec: Number($('#qAutoCut').value), mode: 'calls',
    }) });
    toast(j.added + ' numbers queue mein add ho gaye');
    $('#queueNumbers').value = '';
    refresh();
  } catch (e) { toast('Error: ' + e.message); }
}
$('#queueBtn')?.addEventListener('click', addToQueue);

// ---------- queue audio playback + auto-cut ----------
function clearQueueTimers() {
  for (const t of queueTimers.values()) { clearTimeout(t.play); clearTimeout(t.cut); }
  queueTimers.clear();
  if (activeQueueAudio) {
    try { activeQueueAudio.pause(); } catch {}
    activeQueueAudio = null;
  }
}
async function playQueueAudio(url) {
  try {
    if (activeQueueAudio) { try { activeQueueAudio.pause(); } catch {} }
    activeQueueAudio = new Audio(url);
    const out = audioState.q.output;
    if (out && typeof activeQueueAudio.setSinkId === 'function') await activeQueueAudio.setSinkId(out).catch(() => {});
    await activeQueueAudio.play();
  } catch (e) { /* autoplay may need user gesture; ignore */ }
}
async function endCallQuiet(callId, roomId) {
  try { await api('/api/calls/end', { method: 'POST', body: JSON.stringify({ roomId: roomId || currentRoom, callId }) }); } catch {}
}
function handleQueueAudioPlayback(queueItems, calls, qstate) {
  if (qstate !== 'running') { if (queueTimers.size) clearQueueTimers(); return; }
  const q = settings?.queue || {};
  for (const item of queueItems) {
    if (item.status !== 'calling' || !item.call_id) continue;
    if (item.mode === 'ai') continue; // AI bulk calls are not auto-cut by broadcast sound settings
    const call = calls.find((c) => c.id === item.call_id);
    if (!call || !['calling', 'active'].includes(call.status)) continue;
    if (queueTimers.has(call.id)) continue;
    const playDelay = Math.max(0, Number(q.playDelaySec ?? 1)) * 1000;
    const autoCut = Math.max(3, Number(item.auto_cut_sec || q.autoCutSec || 35)) * 1000;
    const timers = {};
    if (q.audioUrl && q.ready !== false) {
      timers.play = setTimeout(() => { playQueueAudio(q.audioUrl); }, playDelay);
    }
    timers.cut = setTimeout(() => { endCallQuiet(call.id, call.room_id); }, playDelay + autoCut);
    queueTimers.set(call.id, timers);
  }
}
function exportQueue(fmt) {
  const checked = $$('#queueList [data-qcheck]:checked').map((c) => Number(c.dataset.qcheck));
  const rows = cachedQueue.filter((r) => !checked.length || checked.includes(r.id));
  if (!rows.length) return toast('Export ke liye queue khali hai');
  if (fmt === 'csv') {
    const csv = toCsv(['id', 'number', 'name', 'sim', 'status', 'digits', 'result', 'call_status', 'duration_sec'],
      rows.map((r) => [r.id, r.number, r.name, r.sim_slot, r.status, r.digits, r.result, r.call_status || '', r.duration_sec || 0]));
    downloadFile('khansai-queue.csv', csv, 'text/csv;charset=utf-8');
  } else {
    const txt = rows.map((r) => `${r.number}${r.name ? ', ' + r.name : ''} | ${r.status} | ${r.result || r.digits || ''}`).join('\n');
    downloadFile('khansai-queue.txt', txt);
  }
  toast(rows.length + ' rows exported');
}
$('#queueExportCsv')?.addEventListener('click', () => exportQueue('csv'));
$('#queueExportTxt')?.addEventListener('click', () => exportQueue('txt'));

// ---------- keypad responses ----------
async function refreshKeypad() {
  try {
    cachedKeypad = await api('/api/keypad-responses');
    if ($('#keypadCount')) $('#keypadCount').textContent = cachedKeypad.length;
    const el = $('#keypadResponses');
    if (!el) return;
    if (!cachedKeypad.length) { el.innerHTML = '<p class="hint">Abhi koi keypad response save nahi hai.</p>'; return; }
    el.innerHTML = `<table><tr><th>Digit</th><th>Label</th><th>Response</th><th>Time</th><th></th></tr>${cachedKeypad.map((r) => `
      <tr><td><b>${esc(r.digit)}</b></td><td>${esc(r.label)}</td><td>${esc(r.response)}</td><td>${fmtTime(r.created_at)}</td>
      <td><button class="small" data-kpdel="${r.id}">🗑</button></td></tr>`).join('')}</table>`;
  } catch {}
}
$('#keypadAddBtn')?.addEventListener('click', async () => {
  const digit = $('#keypadDigit').value.trim();
  const response = $('#keypadResponse').value.trim();
  if (!digit || !response) return toast('Digit aur response dono bharein');
  try {
    await api('/api/keypad-responses', { method: 'POST', body: JSON.stringify({ digit, label: $('#keypadLabel').value.trim(), response }) });
    $('#keypadDigit').value = ''; $('#keypadLabel').value = ''; $('#keypadResponse').value = '';
    toast('Keypad response added');
    refreshKeypad();
  } catch (e) { toast('Error: ' + e.message); }
});
$('#keypadResponses')?.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-kpdel]');
  if (!b) return;
  try { await api('/api/keypad-responses/' + b.dataset.kpdel, { method: 'DELETE' }); refreshKeypad(); } catch (err) { toast('Error: ' + err.message); }
});
$('#keypadExport')?.addEventListener('click', () => {
  if (!cachedKeypad.length) return toast('Keypad responses khali hain');
  downloadFile('khansai-keypad-responses.csv', toCsv(['digit', 'label', 'response', 'created_at'],
    cachedKeypad.map((r) => [r.digit, r.label, r.response, new Date(r.created_at).toISOString()])), 'text/csv;charset=utf-8');
  toast('Keypad responses exported');
});

// ---------- inbound IVR ----------
async function refreshIvrEvents() {
  try {
    const rows = await api('/api/ivr/events');
    const el = $('#ivrEvents');
    if (!el) return;
    if (!rows.length) { el.innerHTML = '<p class="hint">Abhi koi keypad press record nahi hua.</p>'; return; }
    el.innerHTML = `<table><tr><th>#</th><th>Number</th><th>Digit</th><th>Label</th><th>Response</th><th>Time</th></tr>${rows.map((r) => `
      <tr><td>${r.id}</td><td>${esc(r.number || '—')}</td><td><b>${esc(r.digit || '—')}</b></td><td>${esc(r.label || '—')}</td><td>${esc(r.response || '—')}</td><td>${fmtTime(r.created_at)}</td></tr>`).join('')}</table>`;
  } catch {}
}
$('#ivrSave')?.addEventListener('click', async () => {
  const options = $$('#ivrOptions .ivr-row').map((row) => ({
    digit: row.dataset.digit,
    label: row.querySelector('[data-field="label"]').value.trim(),
    action: row.querySelector('[data-field="action"]').value,
    response: row.querySelector('[data-field="response"]').value.trim(),
  }));
  try {
    const j = await api('/api/settings', { method: 'POST', body: JSON.stringify({ ivr: {
      enabled: $('#ivrEnabled').checked, greeting: $('#ivrGreeting').value, options,
    } }) });
    settings = j.settings;
    toast('IVR settings saved');
  } catch (e) { toast('Error: ' + e.message); }
});
$('#ivrRefresh')?.addEventListener('click', refreshIvrEvents);

// ---------- SMS ----------
let smsSimSingle = 1;
let smsSimBulk = 2;
function smsParts(text) {
  const len = String(text || '').length;
  if (!len) return 0;
  return len <= 160 ? 1 : Math.ceil(len / 153);
}
function updateSmsCounts() {
  const t = $('#smsText')?.value || '';
  if ($('#smsCount')) $('#smsCount').textContent = `${t.length} chars · ${smsParts(t)} SMS`;
  const bt = $('#smsBulkMessage')?.value || '';
  if ($('#smsBulkCharCount')) $('#smsBulkCharCount').textContent = `${bt.length} chars · ${smsParts(bt)} SMS`;
  const recipients = parseContactsClient($('#smsBulkRecipients')?.value || '');
  if ($('#smsBulkCount')) $('#smsBulkCount').textContent = `${recipients.length} / 700`;
  if ($('#smsBulkSendBtn')) $('#smsBulkSendBtn').textContent = `✈ Send ${recipients.length} SMS`;
}
$('#smsText')?.addEventListener('input', updateSmsCounts);
$('#smsBulkMessage')?.addEventListener('input', updateSmsCounts);
$('#smsBulkRecipients')?.addEventListener('input', updateSmsCounts);
$('#smsSimToggle')?.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-sim]');
  if (!b) return;
  smsSimSingle = Number(b.dataset.sim);
  $$('#smsSimToggle button').forEach((x) => x.classList.toggle('active', x === b));
  const btn = $('#smsBtn');
  if (btn) btn.textContent = `✈ Send SMS via SIM ${smsSimSingle}`;
});
$('#smsBulkSimToggle')?.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-sim]');
  if (!b) return;
  smsSimBulk = Number(b.dataset.sim);
  $$('#smsBulkSimToggle button').forEach((x) => x.classList.toggle('active', x === b));
});
$('#smsBtn')?.addEventListener('click', async () => {
  if (!ensureRoom()) return;
  const number = $('#smsNumber').value.trim();
  const message = $('#smsText').value.trim();
  if (!number || !message) return toast('Number aur message dono bharein');
  try {
    await api('/api/sms', { method: 'POST', body: JSON.stringify({ roomId: currentRoom, number, message, simSlot: smsSimSingle }) });
    toast(`SMS job phone ko bhej di gayi (SIM ${smsSimSingle})`);
    refresh();
  } catch (e) { toast('Error: ' + e.message); }
});
$('#smsBulkImport')?.addEventListener('change', async (e) => {
  const f = e.target.files?.[0];
  if (!f) return;
  try {
    const text = await readFileText(f);
    const ta = $('#smsBulkRecipients');
    ta.value = ta.value.trim() ? ta.value.trim() + '\n' + text.trim() : text.trim();
    updateSmsCounts();
    toast('Imported: ' + f.name);
  } catch (err) { toast('Import fail: ' + err.message); }
  e.target.value = '';
});
$('#smsBulkSendBtn')?.addEventListener('click', async () => {
  if (!ensureRoom()) return;
  const contacts = parseContactsClient($('#smsBulkRecipients').value);
  if (!contacts.length) return toast('Recipients add karein');
  if (contacts.length > 700) return toast('Max 700 recipients per batch');
  const message = $('#smsBulkMessage').value.trim();
  if (!message) return toast('Message template likhein');
  try {
    const j = await api('/api/sms/bulk', { method: 'POST', body: JSON.stringify({
      roomId: currentRoom, numbersText: $('#smsBulkRecipients').value, message,
      simSlot: smsSimBulk, delaySec: Number($('#smsBulkDelay').value || 4),
    }) });
    localStorage.setItem('db_sms_batch', j.batchId || '');
    toast(`${j.added} SMS batch queue mein add ho gaya`);
    refresh();
  } catch (e) { toast('Error: ' + e.message); }
});
$('#smsBulkStop')?.addEventListener('click', async () => {
  try {
    await api('/api/sms/state', { method: 'POST', body: JSON.stringify({ action: 'stop' }) });
    toast('Bulk SMS stopped');
    refresh();
  } catch (e) { toast('Error: ' + e.message); }
});
$('#smsRefresh')?.addEventListener('click', refresh);

function renderSms(rows) {
  cachedSms = rows || [];
  const el = $('#smsList');
  if (!el) return;
  if (!cachedSms.length) { el.innerHTML = '<p class="hint">Abhi koi SMS nahi.</p>'; return; }
  el.innerHTML = `<table><tr><th>#</th><th>Number</th><th>Message</th><th>Dir</th><th>Status</th><th>SIM</th><th>Time</th></tr>${cachedSms.slice(0, 300).map((r) => `
    <tr><td>${r.id}</td><td>${esc(r.number)}</td><td>${esc(String(r.message || '').slice(0, 90))}${String(r.message || '').length > 90 ? '…' : ''}</td>
    <td>${esc(r.direction)}</td><td><span class="pill">${esc(r.status)}</span></td><td>${esc(r.sim_slot || 1)}</td><td>${fmtTime(r.created_at)}</td></tr>`).join('')}</table>`;
}
function updateSmsBulkProgress(rows) {
  const el = $('#smsBulkProgress');
  if (!el) return;
  const batchId = localStorage.getItem('db_sms_batch') || '';
  let batch = batchId ? rows.filter((r) => r.batch_id === batchId && r.direction === 'out') : [];
  if (!batch.length) {
    const latest = rows.find((r) => r.direction === 'out' && r.batch_id);
    if (latest && !batchId) batch = rows.filter((r) => r.batch_id === latest.batch_id && r.direction === 'out');
  }
  if (!batch.length) { el.textContent = 'No bulk batch yet.'; return; }
  const count = (st) => batch.filter((r) => r.status === st).length;
  const total = batch.length;
  const sent = count('sent') + count('delivered');
  const pending = count('pending') + count('sending');
  const failed = count('failed') + count('cancelled');
  el.textContent = `Batch ${batch[0].batch_id}: ${sent} sent · ${pending} pending · ${failed} failed/cancelled (${total} total)`;
}

// ---------- AI voice agent ----------
function collectedAiSettings() {
  return {
    voice: $('#aiVoice')?.value || 'Hannah Female',
    audioRoute: $('#aiRouteMirror')?.value || $('#aiAudioRoute')?.value || 'Phone Speaker',
    openingGreeting: $('#aiGreeting')?.value || '',
    persona: $('#aiPrompt')?.value || '',
    latencyPreset,
    sttModel: $('#aiSttModel')?.value || 'Fish Transcribe 2 Pro',
    ttsModel: $('#aiTtsModel')?.value || 'Fish Audio S3 Pro',
    language: $('#aiVoiceLanguage')?.value || 'Auto / Hinglish',
    maxDurationSec: Number($('#aiCallMaxDuration')?.value || 180),
    models: [$('#aiModelPrimary')?.value.trim() || '', $('#aiModelFallback1')?.value.trim() || '', $('#aiModelFallback2')?.value.trim() || ''],
    speakerDeviceId: audioState.a.output || settings?.ai?.speakerDeviceId || '',
    micDeviceId: audioState.a.input || settings?.ai?.micDeviceId || '',
  };
}
async function saveAiSettings(show = true) {
  try {
    const j = await api('/api/settings', { method: 'POST', body: JSON.stringify({ ai: collectedAiSettings() }) });
    settings = j.settings;
    if (show) toast('AI voice settings saved');
    return j.settings;
  } catch (e) { toast('Error saving AI settings: ' + e.message); return null; }
}
$('#aiSaveBtn')?.addEventListener('click', () => saveAiSettings(true));
$('#aiSaveOrder')?.addEventListener('click', () => saveAiSettings(true));
$('#aiPreviewVoice')?.addEventListener('click', () => {
  const text = $('#aiGreeting').value || 'Namaskar! Main Khan Sir\'s AI Academy ki AI assistant bol rahi hoon.';
  speak(text, $('#aiVoiceLanguage').value);
});
$('#emotionChips')?.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tag]');
  if (!b) return;
  const inp = $('#aiGreeting');
  const start = inp.selectionStart ?? inp.value.length;
  const end = inp.selectionEnd ?? inp.value.length;
  const tag = b.dataset.tag + ' ';
  inp.value = inp.value.slice(0, start) + tag + inp.value.slice(end);
  inp.focus();
  inp.selectionStart = inp.selectionEnd = start + tag.length;
});
for (const id of ['#aiAudioRoute', '#aiRouteMirror']) {
  $(id)?.addEventListener('change', (e) => {
    const v = e.target.value;
    if ($('#aiAudioRoute')) $('#aiAudioRoute').value = v;
    if ($('#aiRouteMirror')) $('#aiRouteMirror').value = v;
  });
}
for (const id of ['#aiVoiceLanguage', '#aiCallLanguage']) {
  $(id)?.addEventListener('change', (e) => {
    const v = e.target.value;
    if ($('#aiVoiceLanguage')) $('#aiVoiceLanguage').value = v;
    if ($('#aiCallLanguage')) $('#aiCallLanguage').value = v;
  });
}
$('#aiBulkImport')?.addEventListener('change', async (e) => {
  const f = e.target.files?.[0];
  if (!f) return;
  try {
    const text = await readFileText(f);
    const ta = $('#aiBulkNumbers');
    ta.value = ta.value.trim() ? ta.value.trim() + '\n' + text.trim() : text.trim();
    toast('Imported: ' + f.name);
  } catch (err) { toast('Import fail: ' + err.message); }
  e.target.value = '';
});
$('#aiBulkOpenQueue')?.addEventListener('click', () => switchTab('queue'));
$('#aiBulkAddBtn')?.addEventListener('click', async () => {
  if (!ensureRoom()) return;
  const text = $('#aiBulkNumbers').value;
  if (!parseContactsClient(text).length) return toast('Numbers paste karein');
  await loadSettings();
  await saveQueueSettings(false);
  try {
    const j = await api('/api/queue/bulk', { method: 'POST', body: JSON.stringify({
      roomId: currentRoom, numbersText: text, simSlot: Number($('#aiBulkSim').value),
      delaySec: Number($('#qDelay')?.value || 5), ringTimeoutSec: Number($('#qRing')?.value || 30),
      maxDurationSec: Number($('#aiBulkMaxDuration').value || 180),
      autoCutSec: Number($('#aiBulkMaxDuration').value || 180), mode: 'ai',
    }) });
    toast(`${j.added} numbers AI queue mein add ho gaye`);
    $('#aiBulkNumbers').value = '';
    renderAiBulkSummary();
    refresh();
  } catch (e) { toast('Error: ' + e.message); }
});
function renderAiBulkSummary() {
  const el = $('#aiBulkSummary');
  if (!el) return;
  const aiItems = cachedQueue.filter((i) => i.mode === 'ai');
  const waiting = aiItems.filter((i) => i.status === 'waiting').length;
  const calling = aiItems.filter((i) => i.status === 'calling').length;
  const done = aiItems.filter((i) => i.status === 'done').length;
  const failed = aiItems.filter((i) => i.status === 'failed').length;
  el.innerHTML = `
    <div class="summary-tile"><b>${waiting}</b><span>AI queue pending</span></div>
    <div class="summary-tile"><b>${calling}</b><span>Dialing now</span></div>
    <div class="summary-tile"><b>${done}</b><span>Completed AI calls</span></div>
    <div class="summary-tile"><b>${failed}</b><span>Failed AI calls</span></div>
    <div class="summary-tile"><b>${esc(settings?.queue?.state || 'running')}</b><span>Queue state</span></div>
    <div class="summary-tile"><b>${cachedCalls.filter((c) => c.ai_mode || c.source === 'ai' || c.source === 'ai_bulk').length}</b><span>Recorded AI calls</span></div>`;
}

let ttsAudio = null;
let ttsUrl = '';
let ttsSeq = 0;
let ttsFinish = null;
function stopSpeaking() {
  ttsSeq++;
  const finish = ttsFinish;
  ttsFinish = null;
  if (ttsAudio) { try { ttsAudio.pause(); } catch {} ttsAudio = null; }
  if (ttsUrl) { try { URL.revokeObjectURL(ttsUrl); } catch {} ttsUrl = ''; }
  if ('speechSynthesis' in window) { try { speechSynthesis.cancel(); } catch {} }
  if (finish) { try { finish(); } catch {} }
}
function speakBrowser(clean, langHint = '') {
  if (!('speechSynthesis' in window)) { toast('Is browser mein TTS nahi hai'); return Promise.resolve(); }
  speechSynthesis.cancel();
  const english = /english/i.test(langHint || '');
  const u = new SpeechSynthesisUtterance(clean);
  u.lang = english ? 'en-IN' : 'hi-IN';
  const voiceName = $('#aiVoice')?.value || '';
  const voices = speechSynthesis.getVoices();
  const preferred = voices.find((v) => v.lang.startsWith(english ? 'en' : 'hi') && (/female|hannah|aria|nisha/i.test(v.name) === !/male|rohan|kabir/i.test(voiceName)));
  if (preferred) u.voice = preferred;
  u.rate = /relaxed/i.test(latencyPreset) ? 0.92 : /fast/i.test(latencyPreset) ? 1.08 : 1.0;
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (ttsFinish === finish) ttsFinish = null;
      resolve();
    };
    ttsFinish = finish;
    u.onend = finish;
    u.onerror = finish;
    speechSynthesis.speak(u);
  });
}
function edgeVoiceForCall(langHint = '') {
  const picked = $('#aiVoice')?.value || 'Hannah Female';
  const english = /english/i.test(langHint || '');
  const map = {
    'Hannah Female': english ? 'en-IN-NeerjaNeural' : 'hi-IN-SwaraNeural',
    'Aria Female': 'en-IN-NeerjaNeural',
    'Nisha Female (Hinglish)': 'hi-IN-SwaraNeural',
    'Rohan Male (Hinglish)': 'hi-IN-MadhurNeural',
    'Kabir Male': 'en-IN-PrabhatNeural',
    'Custom voice': english ? 'en-IN-NeerjaNeural' : 'hi-IN-SwaraNeural',
  };
  return map[picked] || 'hi-IN-SwaraNeural';
}
function aiOutputSinkId() {
  return audioState?.a?.output || settings?.ai?.speakerDeviceId || '';
}
async function routeAudioToAiSink(audio) {
  const sink = aiOutputSinkId();
  if (!sink || !audio || typeof audio.setSinkId !== 'function') return;
  try { await audio.setSinkId(sink); } catch { /* sink unplugged — keep system default */ }
}
let lastAiSpokenText = '';
let lastAiSpokenAt = 0;
let lastAiSpokenEndAt = 0;
function markAiSpoken(text) {
  lastAiSpokenText = String(text || '');
  lastAiSpokenAt = Date.now();
  lastAiSpokenEndAt = 0;
}
function markAiSpokenEnd(text) {
  if (String(text || '') === lastAiSpokenText) lastAiSpokenEndAt = Date.now();
}
function useBrowserTts() {
  return /browser/i.test(String(settings?.ai?.ttsModel || $('#aiTtsModel')?.value || ''));
}
function setLoopMicEnabled(loop, enabled) {
  if (!loop?.stream) return;
  try { loop.stream.getAudioTracks().forEach((t) => { t.enabled = !!enabled; }); } catch {}
}
function base64ToBlob(b64, mime = 'audio/mpeg') {
  const bin = atob(String(b64 || ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}
function normalizeSpeechWords(text) {
  return String(text || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}
function isSelfEchoText(text) {
  const t = normalizeSpeechWords(text);
  if (!t) return true;
  const ref = normalizeSpeechWords(lastAiSpokenText);
  const nowMs = Date.now();
  if (!ref || nowMs - lastAiSpokenAt > 15000) return false;
  const endedAt = lastAiSpokenEndAt || lastAiSpokenAt;
  const sinceEnd = nowMs - endedAt;
  if (sinceEnd > 8000) return false;
  if (t === ref) return true;
  if (t.length >= 12 && (t.includes(ref) || ref.includes(t))) return true;
  const words = t.split(' ').filter(Boolean);
  // A one/two-word caller line ("hello", "haan ji") must never be eaten by the echo guard.
  if (words.length <= 2) return false;
  const refWords = new Set(ref.split(' '));
  let hits = 0;
  for (const w of words) if (refWords.has(w)) hits++;
  const ratio = hits / words.length;
  if (sinceEnd <= 3000) return ratio >= 0.8;
  return ratio >= 0.9 && t.length >= 20;
}
async function speak(text, langHint = '', preloadedBlob = null) {
  const clean = String(text || '').replace(/\[[^\]]+\]/g, '').replace(/\s+/g, ' ').trim();
  if (!clean) return;
  stopSpeaking();
  markAiSpoken(clean);
  const seq = ttsSeq;
  try {
    if (useBrowserTts() && !preloadedBlob) {
      await speakBrowser(clean, langHint);
      return;
    }
    const voice = edgeVoiceForCall(langHint);
    const rate = /relaxed/i.test(latencyPreset) ? -6 : /fast/i.test(latencyPreset) ? 8 : 0;
    let blob = preloadedBlob;
    if (!blob) {
      const r = await fetch('/api/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-admin-token': tok() },
        body: JSON.stringify({ text: clean, voice, language: langHint, rate }),
      });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        throw new Error(j.error || ('TTS HTTP ' + r.status));
      }
      blob = await r.blob();
    }
    if (seq !== ttsSeq) return;
    if (ttsUrl) { try { URL.revokeObjectURL(ttsUrl); } catch {} }
    ttsUrl = URL.createObjectURL(blob);
    const audio = new Audio(ttsUrl);
    await routeAudioToAiSink(audio);
    if (seq !== ttsSeq) return;
    ttsAudio = audio;
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (ttsFinish === finish) ttsFinish = null;
        if (ttsAudio === audio) {
          ttsAudio = null;
          if (ttsUrl) { try { URL.revokeObjectURL(ttsUrl); } catch {} ttsUrl = ''; }
        }
        resolve();
      };
      ttsFinish = finish;
      audio.onended = finish;
      audio.onerror = finish;
      audio.play().catch(finish);
    });
  } catch (e) {
    if (seq === ttsSeq) await speakBrowser(clean, langHint);
  } finally {
    markAiSpokenEnd(clean);
  }
}
function renderTranscript(items) {
  const el = $('#transcript');
  if (!el) return;
  el.innerHTML = (items || []).map((m) => {
    const label = m.speaker === 'caller' ? 'CALLER' : m.speaker === 'ai' ? 'AI' : 'OPERATOR';
    return `<div class="msg ${esc(m.speaker === 'operator' ? 'operator' : m.speaker)}"><b>${label}</b>${esc(m.text)}</div>`;
  }).join('');
  el.scrollTop = 1e9;
}
function pushHistory(speaker, text, persist = true) {
  history.push({ speaker, text });
  history = history.slice(-60);
  localStorage.setItem('db_history', JSON.stringify(history));
  renderTranscript(history);
  if (persist && currentRoom) {
    api('/api/transcripts', { method: 'POST', body: JSON.stringify({ roomId: currentRoom, callId: activeAiCallId, speaker, text }) }).catch(() => {});
  }
}
async function syncCallTranscript(callId) {
  try {
    const items = await api('/api/transcripts?callId=' + callId);
    const key = items.map((x) => `${x.id}:${x.text.length}`).join('|');
    if (key !== lastTranscriptKey && items.length) {
      lastTranscriptKey = key;
      const mapped = items.map((x) => ({ speaker: x.speaker, text: x.text }));
      history = mapped.slice(-60);
      localStorage.setItem('db_history', JSON.stringify(history));
      renderTranscript(mapped);
    }
  } catch {}
}

// ---------- Automatic AI conversation loop (caller audio -> STT -> AI -> TTS) ----------
const AI_LOOP_DEFAULTS = {
  answerWaitMs: 8000,
  pollMs: 900,
  flushMs: 180,
  startRms: 0.022,
  silenceRms: 0.014,
  noiseAlpha: 0.05,
  minSegmentMs: 320,
  maxSegmentMs: 10000,
  tickMs: 50,
  maxUploadBytes: 8 * 1024 * 1024,
};
// Shorter endpointing cuts the dead air after a short word like "hello" without clipping longer sentences.
const AI_SILENCE_BY_PRESET = { fast: 380, balanced: 520, relaxed: 780 };
const AI_FINAL_STATUSES = new Set(['completed', 'failed', 'ended', 'cancelled', 'missed', 'rejected', 'busy', 'no_answer', 'disconnected']);
let aiLoop = null;
const aiAutoTried = new Set();
const aiDelay = (ms) => new Promise((r) => setTimeout(r, ms));
const aiLoopLang = () => $('#aiCallLanguage')?.value || settings?.ai?.language || 'Auto / Hinglish';
const isAiCallFinal = (status) => AI_FINAL_STATUSES.has(String(status || ''));
function resetMicMeter() { const el = $('#aiMicLevel'); if (el) el.style.width = '0%'; }

function syncAiPhaseLine(loop) {
  const hint = $('#aiLoopHint');
  if (!hint || !loop || aiLoop !== loop) return;
  const phase = loop.phase || 'connecting';
  const timing = loop.lastLatencyMs ? ` · last reply ${(loop.lastLatencyMs / 1000).toFixed(1)}s` : '';
  const msg = {
    connecting: 'Mic connect kar raha hai…',
    waiting: 'Call ka jawab aa raha hai… jaise hi phone utha, AI greeting bolegi.',
    greeting: 'AI greeting bol rahi hai…',
    listening: `🎧 Sun raha hoon — caller bolna shuru kare…${timing}`,
    transcribing: '📝 Caller ki baat text me badal rahi hai…',
    thinking: '🧠 AI jawab soch raha hai…',
    speaking: '🔊 AI bol raha hai… (mic pause, echo se bachne ke liye)',
    error: 'Loop error — mic permission aur server STT check karein.',
  }[phase] || phase;
  hint.textContent = msg;
}
function setAiPhase(loop, phase) {
  if (!loop || aiLoop !== loop) return;
  loop.phase = phase;
  const labels = {
    connecting: 'mic connect…', waiting: 'call ka jawab…', greeting: 'greeting…',
    listening: 'sun raha hoon…', transcribing: 'samajh raha hoon…', thinking: 'soch raha hai…',
    speaking: 'bol raha hai…', error: 'error',
  };
  const el = $('#aiLiveBadge');
  if (el) {
    el.textContent = labels[phase] || phase;
    el.classList.toggle('online', phase === 'listening' || phase === 'speaking');
  }
  syncAiPhaseLine(loop);
}
function pickRecorderMime() {
  if (!window.MediaRecorder || typeof MediaRecorder.isTypeSupported !== 'function') return '';
  const list = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  return list.find((m) => { try { return MediaRecorder.isTypeSupported(m); } catch { return false; } }) || '';
}
async function openLoopAudio() {
  const audio = {
    echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1,
    googEchoCancellation: true, googNoiseSuppression: true, googAutoGainControl: true,
  };
  const deviceId = settings?.ai?.micDeviceId || '';
  if (deviceId) {
    try { return await navigator.mediaDevices.getUserMedia({ audio: { ...audio, deviceId: { exact: deviceId } } }); }
    catch { /* configured device unplugged — fall back to default mic */ }
  }
  return navigator.mediaDevices.getUserMedia({ audio });
}
async function waitForCallAnswered(loop) {
  const started = Date.now();
  let lastState = '';
  while (aiLoop === loop && loop.active && Date.now() - started < AI_LOOP_DEFAULTS.answerWaitMs) {
    try {
      const calls = await api('/api/calls?limit=300');
      const c = calls.find((x) => x.id === loop.callId);
      if (c) {
        lastState = c.status;
        if (isAiCallFinal(c.status)) return 'ended';
        if (c.status === 'active') return 'active';
      }
    } catch {}
    await aiDelay(AI_LOOP_DEFAULTS.pollMs);
  }
  if (aiLoop !== loop || !loop.active) return 'ended';
  return lastState === 'calling' ? 'unconfirmed' : 'unknown';
}
function aiTextLooksLikeNoise(text) {
  const t = String(text || '').trim();
  if (t.replace(/[\s.,!?।…"'()-]/g, '').length < 2) return true;
  const norm = t.toLowerCase().replace(/[\s.,!?।…"']/g, ' ').replace(/\s+/g, ' ').trim();
  const noise = new Set([
    'thank you', 'thanks', 'thank you for watching', 'thanks for watching', 'thank you so much',
    'thanks a lot', 'bye', 'bye bye', 'you', 'music', 'subscribe', 'please subscribe',
    'like and subscribe', 'transcribed by', 'subtitles by', 'amara', 'thank you very much',
  ]);
  if (noise.has(norm)) return true;
  if (/^(thank you|thanks)( very much)?[.!]*$/.test(norm)) return true;
  if (/^(धन्यवाद|शुक्रिया|धन्यवाद।|शुक्रिया।)$/.test(t)) return true;
  return false;
}
function startCallerSegment(loop) {
  if (!loop.stream || typeof MediaRecorder === 'undefined') return;
  setLoopMicEnabled(loop, true);
  try {
    const mime = pickRecorderMime();
    const rec = mime
      ? new MediaRecorder(loop.stream, { mimeType: mime, audioBitsPerSecond: 32000 })
      : new MediaRecorder(loop.stream, { audioBitsPerSecond: 32000 });
    loop.recorder = rec;
    loop.chunks = [];
    loop.segStart = performance.now();
    loop.silenceSince = 0;
    rec.ondataavailable = (ev) => { if (ev.data && ev.data.size) loop.chunks.push(ev.data); };
    rec.onerror = () => { if (loop.recorder === rec) loop.recorder = null; };
    rec.onstop = () => {
      const chunks = loop.chunks;
      loop.chunks = [];
      if (loop.recorder === rec) loop.recorder = null;
      if (aiLoop !== loop || !loop.active) return;
      const type = String(rec.mimeType || mime || 'audio/webm').split(';')[0];
      const blob = new Blob(chunks, { type });
      const durMs = performance.now() - loop.segStart;
      if (blob.size < 700 || durMs < 300) return;
      handleCallerAudio(loop, blob, durMs);
    };
    rec.start();
  } catch (e) {
    loop.recorder = null;
    if (!loop.recErrorShown) { loop.recErrorShown = true; toast('Recorder error: ' + (e?.message || e), 5000); }
  }
}
function stopCallerSegment(loop) {
  const rec = loop.recorder;
  if (rec && rec.state !== 'inactive') { try { rec.stop(); } catch { loop.recorder = null; } }
}
function startAiVad(loop) {
  const analyser = loop.analyser;
  const samples = loop.samples;
  let speechFrames = 0;
  loop.vadTimer = setInterval(() => {
    if (aiLoop !== loop || !loop.active || !analyser) return;
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
    const rms = Math.sqrt(sum / samples.length);
    const meter = $('#aiMicLevel');
    if (loop.paused || loop.processing) {
      speechFrames = 0;
      loop.silenceSince = 0;
      if (meter) meter.style.width = '0%';
      return;
    }
    if (meter) meter.style.width = Math.min(100, Math.round(rms * 420)) + '%';
    const startThreshold = Math.max(AI_LOOP_DEFAULTS.startRms, loop.noiseFloor * 3);
    const silenceThreshold = Math.max(AI_LOOP_DEFAULTS.silenceRms, loop.noiseFloor * 1.6);
    if (!loop.recorder) {
      if (rms > startThreshold) {
        speechFrames++;
        if (speechFrames >= 2) { speechFrames = 0; startCallerSegment(loop); }
      } else {
        speechFrames = 0;
        loop.noiseFloor = loop.noiseFloor * (1 - AI_LOOP_DEFAULTS.noiseAlpha) + rms * AI_LOOP_DEFAULTS.noiseAlpha;
      }
      return;
    }
    const nowMs = performance.now();
    if (nowMs - loop.segStart >= AI_LOOP_DEFAULTS.maxSegmentMs) { stopCallerSegment(loop); return; }
    if (rms < silenceThreshold) {
      if (!loop.silenceSince) loop.silenceSince = nowMs;
      else if (nowMs - loop.silenceSince >= loop.silenceMs && nowMs - loop.segStart >= AI_LOOP_DEFAULTS.minSegmentMs) stopCallerSegment(loop);
    } else {
      loop.silenceSince = 0;
    }
  }, AI_LOOP_DEFAULTS.tickMs);
  loop.vadTimer.unref?.();
}
async function runAiTurn(loop, text) {
  const lang = aiLoopLang();
  const browserTts = useBrowserTts();
  pushHistory('caller', text, true);
  // history already contains the current caller line; send everything before it so
  // the server's transcript parameter is not appended twice.
  const priorHistory = history.slice(0, -1);
  setAiPhase(loop, 'thinking');
  const aiStart = performance.now();
  let j;
  try {
    j = await api('/api/ai/reply', { method: 'POST', body: JSON.stringify({
      transcript: text, history: priorHistory, systemPrompt: $('#aiPrompt')?.value || '', greeting: $('#aiGreeting')?.value || '',
      language: lang, roomId: currentRoom, callId: loop.callId,
      // When Edge TTS is active, synthesize the MP3 right after the AI reply so playback
      // starts without a second HTTP round trip.
      withAudio: !browserTts,
      voice: edgeVoiceForCall(lang),
      rate: /relaxed/i.test(latencyPreset) ? -6 : /fast/i.test(latencyPreset) ? 8 : 0,
    }) });
  } catch (e) {
    toast('AI reply error: ' + e.message, 5000);
    return;
  }
  const aiMs = Math.round(performance.now() - aiStart);
  if (aiLoop !== loop || !loop.active) return;
  if (!j.reply) {
    if (j.mode === 'manual') toast("Server pe GROQ_API_KEY set nahi hai — manual reply box use karein.", 5000);
    else toast('AI error: ' + (j.detail || j.mode || 'empty reply'), 5000);
    return;
  }
  pushHistory('ai', j.reply, false);
  loop.paused = true;
  setAiPhase(loop, 'speaking');
  const preloaded = j.audioBase64 ? base64ToBlob(j.audioBase64, j.audioMime || 'audio/mpeg') : null;
  const speakStart = performance.now();
  await speak(j.reply, lang, preloaded);
  const speakMs = Math.round(performance.now() - speakStart);
  const sttMs = Number(loop.timings?.sttMs) || 0;
  loop.lastLatencyMs = sttMs + aiMs;
  loop.timings = { sttMs, aiMs, speakMs };
  console.info('[AI loop timing]', loop.timings);
  if (aiLoop !== loop || !loop.active) return;
  await aiDelay(AI_LOOP_DEFAULTS.flushMs);
}
async function handleCallerAudio(loop, blob, durMs) {
  if (aiLoop !== loop || !loop.active) return;
  if (blob.size > AI_LOOP_DEFAULTS.maxUploadBytes) return;
  loop.processing = true;
  // Half-duplex guard: the laptop mic is physically muted while STT/AI/TTS runs,
  // so the phone never re-uploads the laptop speaker's own AI voice.
  setLoopMicEnabled(loop, false);
  setAiPhase(loop, 'transcribing');
  const lang = aiLoopLang();
  const sttStart = performance.now();
  try {
    const r = await fetch('/api/stt?language=' + encodeURIComponent(lang), {
      method: 'POST',
      headers: { 'Content-Type': blob.type || 'audio/webm', 'x-admin-token': tok() },
      body: blob,
    });
    const j = await r.json().catch(() => ({}));
    loop.timings = { ...(loop.timings || {}), sttMs: Math.round(performance.now() - sttStart) };
    if (aiLoop !== loop || !loop.active) return;
    if (!r.ok) throw new Error(j.error || ('STT HTTP ' + r.status));
    const text = String(j.text || '').trim();
    if (!text || aiTextLooksLikeNoise(text) || isSelfEchoText(text)) return;
    await runAiTurn(loop, text);
  } catch (e) {
    if (aiLoop === loop) toast('STT error: ' + (e?.message || e), 5000);
  } finally {
    if (aiLoop === loop && loop.active) {
      loop.processing = false;
      loop.paused = false;
      setLoopMicEnabled(loop, true);
      loop.noiseFloor = 0.012;
      loop.silenceSince = 0;
      if (loop.recorder) stopCallerSegment(loop);
      setAiPhase(loop, 'listening');
    }
  }
}
function startRecognitionFallback(loop) {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { toast('Is browser me SpeechRecognition fallback nahi hai.', 5000); stopAiConversationLoop('no stt support'); return; }
  let rec;
  try { rec = new SR(); } catch { stopAiConversationLoop('recognition init fail'); return; }
  loop.fallbackRec = rec;
  rec.lang = /english/i.test(aiLoopLang()) ? 'en-IN' : 'hi-IN';
  rec.continuous = true;
  rec.interimResults = false;
  rec.onresult = (e) => {
    if (aiLoop !== loop || !loop.active || loop.paused || loop.processing) return;
    const last = e.results[e.results.length - 1];
    const text = String(last?.[0]?.transcript || '').trim();
    if (!text || aiTextLooksLikeNoise(text) || isSelfEchoText(text)) return;
    loop.processing = true;
    runAiTurn(loop, text).catch(() => {}).finally(() => {
      if (aiLoop === loop && loop.active) { loop.processing = false; loop.paused = false; setAiPhase(loop, 'listening'); }
    });
  };
  rec.onerror = (e) => {
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
      toast('SpeechRecognition mic permission nahi mili.', 5000);
      stopAiConversationLoop('mic denied');
    }
  };
  rec.onend = () => { if (aiLoop === loop && loop.active) { try { rec.start(); } catch {} } };
  rec.onstart = () => setAiPhase(loop, 'listening');
  try { rec.start(); } catch { stopAiConversationLoop('recognition start fail'); }
}
async function startAiConversationLoop(callId) {
  if (!callId) return;
  if (aiLoop) stopAiConversationLoop('restart');
  const loop = {
    callId, active: true, phase: 'connecting', paused: true, processing: false, greeted: false,
    stream: null, ctx: null, source: null, analyser: null, samples: null,
    recorder: null, chunks: [], segStart: 0, silenceSince: 0,
    silenceMs: AI_SILENCE_BY_PRESET[latencyPreset] || 520,
    noiseFloor: 0.012, vadTimer: null, fallbackRec: null,
  };
  aiLoop = loop;
  setAiPhase(loop, 'connecting');
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('getUserMedia support nahi hai');
    loop.stream = await openLoopAudio();
    if (aiLoop !== loop || !loop.active) { loop.stream.getTracks().forEach((t) => t.stop()); return; }
    if (typeof MediaRecorder === 'undefined') throw new Error('MediaRecorder support nahi hai');
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) throw new Error('AudioContext support nahi hai');
    loop.ctx = new AC();
    loop.source = loop.ctx.createMediaStreamSource(loop.stream);
    loop.analyser = loop.ctx.createAnalyser();
    loop.analyser.fftSize = 1024;
    loop.analyser.smoothingTimeConstant = 0.2;
    loop.source.connect(loop.analyser);
    loop.samples = new Float32Array(loop.analyser.fftSize);
    try { await loop.ctx.resume(); } catch {}
    if (aiLoop !== loop || !loop.active) return;
    setAiPhase(loop, 'waiting');
    const answer = await waitForCallAnswered(loop);
    if (aiLoop !== loop || !loop.active) return;
    if (answer === 'ended') {
      toast('AI call khatam ho gayi — conversation loop band.', 4000);
      stopAiConversationLoop('ended');
      return;
    }
    const greeting = String($('#aiGreeting')?.value || '').trim();
    if (greeting && !loop.greeted) {
      loop.greeted = true;
      loop.paused = true;
      setLoopMicEnabled(loop, false);
      pushHistory('ai', greeting, true);
      setAiPhase(loop, 'greeting');
      await speak(greeting, aiLoopLang());
      if (aiLoop !== loop || !loop.active) return;
      await aiDelay(AI_LOOP_DEFAULTS.flushMs);
      setLoopMicEnabled(loop, true);
    }
    loop.noiseFloor = 0.012;
    loop.paused = false;
    loop.processing = false;
    setAiPhase(loop, 'listening');
    startAiVad(loop);
    toast('AI auto conversation shuru — ab caller ki baat sunkar khud reply karega.', 4000);
  } catch (e) {
    if (aiLoop !== loop) return;
    const msg = String(e?.message || e);
    if (e?.name === 'NotAllowedError' || /permission|denied|NotAllowed/i.test(msg)) {
      toast('Mic permission chahiye auto AI conversation ke liye. Browser address bar se Allow karein, phir Call with AI dobara dabayein.', 7000);
      stopAiConversationLoop('mic denied');
      return;
    }
    if (/MediaRecorder|AudioContext|getUserMedia support/i.test(msg) && (window.SpeechRecognition || window.webkitSpeechRecognition)) {
      startRecognitionFallback(loop);
      return;
    }
    toast('AI loop error: ' + msg, 6000);
    stopAiConversationLoop('error');
  }
}
function stopAiConversationLoop(reason = '') {
  const loop = aiLoop;
  aiLoop = null;
  if (!loop) { resetMicMeter(); return; }
  loop.active = false;
  loop.paused = true;
  try { clearInterval(loop.vadTimer); } catch {}
  if (loop.recorder) {
    try { loop.recorder.onstop = null; loop.recorder.stop(); } catch {}
    loop.recorder = null;
  }
  if (loop.fallbackRec) {
    try { loop.fallbackRec.onend = null; loop.fallbackRec.stop(); } catch {}
    loop.fallbackRec = null;
  }
  if (loop.source) { try { loop.source.disconnect(); } catch {} }
  if (loop.ctx) { try { loop.ctx.close(); } catch {} }
  if (loop.stream) { try { loop.stream.getTracks().forEach((t) => t.stop()); } catch {} }
  loop.stream = null;
  resetMicMeter();
  if (reason !== 'restart') stopSpeaking();
  const el = $('#aiLiveBadge');
  if (el) el.classList.remove('online');
  const hint = $('#aiLoopHint');
  if (hint) {
    const why = (reason === 'ended' || reason === 'call ended') ? 'Call khatam — conversation loop band.'
      : reason === 'user' ? 'Loop user ne band kiya.'
      : reason === 'restart' ? 'Loop restart ho raha hai…'
      : reason ? `Loop band (${reason}).`
      : 'Auto conversation loop idle.';
    hint.textContent = why;
  }
  if (reason !== 'restart' && el) {
    const call = (cachedCalls || []).find((c) => c.id === activeAiCallId);
    el.textContent = call ? call.status : 'idle';
  }
}
function maybeAutoAttachAiLoop(calls) {
  if (aiLoop) return;
  if (localStorage.getItem('db_ai_auto_bulk') !== '1') return;
  const live = (calls || [])
    .filter((c) => c.source === 'ai_bulk' && ['calling', 'active'].includes(c.status) && !aiAutoTried.has(c.id))
    .sort((a, b) => b.id - a.id)[0];
  if (!live) return;
  aiAutoTried.add(live.id);
  activeAiCallId = live.id;
  lastCallId = live.id;
  localStorage.setItem('db_ai_call', String(live.id));
  lastTranscriptKey = '';
  history = [];
  localStorage.setItem('db_history', '[]');
  renderTranscript([]);
  updateAiCallStatusUI(live);
  toast(`Bulk AI call #${live.id} (${live.number}) — auto conversation loop attach ho gaya.`, 4000);
  startAiConversationLoop(live.id);
}
const aiAutoLoopEl = $('#aiAutoLoop');
if (aiAutoLoopEl) {
  aiAutoLoopEl.checked = localStorage.getItem('db_ai_auto_bulk') === '1';
  aiAutoLoopEl.addEventListener('change', () => {
    localStorage.setItem('db_ai_auto_bulk', aiAutoLoopEl.checked ? '1' : '0');
    toast(aiAutoLoopEl.checked ? 'Bulk AI calls par auto conversation loop on.' : 'Bulk AI auto loop off.');
  });
}

$('#aiReplyBtn')?.addEventListener('click', async () => {
  const text = $('#callerText').value.trim();
  if (!text) return;
  $('#callerText').value = '';
  pushHistory('caller', text);
  const btn = $('#aiReplyBtn');
  btn.disabled = true; btn.textContent = 'Soch raha hai…';
  try {
    const j = await api('/api/ai/reply', { method: 'POST', body: JSON.stringify({
      transcript: text, history, systemPrompt: $('#aiPrompt').value, greeting: $('#aiGreeting').value,
      language: $('#aiCallLanguage').value, roomId: currentRoom, callId: activeAiCallId,
    }) });
    if (j.reply) {
      pushHistory('ai', j.reply, false);
      speak(j.reply, $('#aiCallLanguage').value);
    } else if (j.mode === 'manual') {
      toast("Server pe GROQ_API_KEY ya OPENROUTER_API_KEY set nahi hai — Manual reply box se jawab bolo.", 5000);
    } else {
      toast('AI error: ' + (j.detail || j.mode), 5000);
    }
  } catch (e) { toast('Error: ' + e.message); }
  btn.disabled = false; btn.textContent = 'AI jawab banao';
});
$('#sayBtn')?.addEventListener('click', () => {
  const t = $('#manualReply').value.trim();
  if (!t) return;
  pushHistory('operator', t);
  speak(t, $('#aiCallLanguage').value);
  $('#manualReply').value = '';
});
$('#micBtn')?.addEventListener('click', () => {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return toast('Mic recognition is browser mein nahi hai (Chrome use karo)');
  const rec = new SR();
  rec.lang = /english/i.test($('#aiCallLanguage')?.value || '') ? 'en-IN' : 'hi-IN';
  rec.interimResults = false;
  rec.onresult = (e) => {
    $('#callerText').value = e.results[0][0].transcript;
    toast('Caller text mil gaya — AI jawab banao dabayein');
  };
  rec.onerror = (e) => toast('Mic error: ' + e.error);
  try { rec.start(); } catch (err) { toast('Mic error: ' + err.message); }
});

async function callWithAi() {
  if (!ensureRoom()) return;
  const number = $('#aiCallNumber').value.trim();
  if (!number) return toast('Phone number daalein');
  stopAiConversationLoop('restart');
  stopSpeaking();
  await loadSettings();
  await saveAiSettings(false);
  try {
    const j = await api('/api/calls', { method: 'POST', body: JSON.stringify({
      roomId: currentRoom, number, name: $('#aiCallName').value.trim(),
      simSlot: Number($('#aiCallSim').value), source: 'ai', aiMode: true,
      language: $('#aiCallLanguage').value, maxDurationSec: Number($('#aiCallMaxDuration').value || 180),
      audioRoute: $('#aiAudioRoute')?.value || $('#aiRouteMirror')?.value || settings?.ai?.audioRoute || 'Phone Speaker',
    }) });
    activeAiCallId = j.callId;
    lastCallId = j.callId;
    localStorage.setItem('db_ai_call', String(activeAiCallId));
    lastTranscriptKey = '';
    history = [];
    localStorage.setItem('db_history', '[]');
    renderTranscript([]);
    updateAiCallStatusUI({ id: j.callId, number, name: $('#aiCallName').value.trim(), sim_slot: Number($('#aiCallSim').value), status: 'calling', created_at: Date.now(), duration_sec: 0 });
    toast('AI call shuru — callId ' + j.callId);
    startAiConversationLoop(j.callId).catch((e) => toast('AI loop error: ' + e.message, 5000));
    refresh();
  } catch (e) { toast('Error: ' + e.message); }
}
$('#aiCallBtn')?.addEventListener('click', callWithAi);
$('#aiEndBtn')?.addEventListener('click', async () => {
  if (!ensureRoom()) return;
  stopAiConversationLoop('user');
  stopSpeaking();
  try {
    await api('/api/calls/end', { method: 'POST', body: JSON.stringify({ roomId: currentRoom, callId: activeAiCallId || lastCallId }) });
    toast('AI call end command bheja gaya');
    refresh();
  } catch (e) { toast('Error: ' + e.message); }
});

function updateAiCallStatusUI(call) {
  const st = $('#aiCallStatus');
  if (!st || !call) return;
  const live = ['calling', 'active'].includes(call.status);
  st.className = 'call-status ' + (live ? 'ringing' : 'ended');
  if (live) st.textContent = `AI Call in progress — ${call.number}${call.name ? ' · ' + call.name : ''} (${call.status})${aiLoop && aiLoop.active ? ' · ' + (aiLoop.phase || 'live') : ''}`;
  else st.textContent = `AI call ${call.status} · ${fmtDur(call.duration_sec || 0)}${call.number ? ' · ' + call.number : ''}`;
  if ($('#aiLiveBadge') && !(aiLoop && aiLoop.active)) $('#aiLiveBadge').textContent = call.status;
  if ($('#aiLiveCallInfo')) $('#aiLiveCallInfo').textContent = `${call.number || ''}${call.name ? ' · ' + call.name : ''} · SIM ${call.sim_slot || 1} · ${fmtTime(call.created_at)}`;
}
function updateAiLiveStatus(calls) {
  if (aiLoop && aiLoop.active) {
    const liveCall = (calls || []).find((c) => c.id === aiLoop.callId);
    if (!liveCall || isAiCallFinal(liveCall.status)) stopAiConversationLoop('call ended');
  }
  if (!activeAiCallId) {
    maybeAutoAttachAiLoop(calls);
    if (!aiLoop) {
      if ($('#aiLiveBadge')) $('#aiLiveBadge').textContent = 'idle';
      const st = $('#aiCallStatus');
      if (st && !st.classList.contains('ringing')) { st.className = 'call-status'; st.textContent = 'Idle — number daal kar Call with AI dabayein.'; }
    }
    return;
  }
  const call = calls.find((c) => c.id === activeAiCallId);
  if (call) {
    if (isAiCallFinal(call.status) && aiLoop) stopAiConversationLoop('call ended');
    updateAiCallStatusUI(call);
    if (['calling', 'active'].includes(call.status) && !aiLoop) syncCallTranscript(call.id);
  }
  maybeAutoAttachAiLoop(calls);
}
function renderAiRecorded(calls) {
  const list = calls.filter((c) => c.ai_mode || c.source === 'ai' || c.source === 'ai_bulk');
  if ($('#aiRecordedCount')) $('#aiRecordedCount').textContent = list.length;
  const el = $('#aiRecordedCalls');
  if (!el) return;
  if (!list.length) { el.innerHTML = '<p class="hint">Abhi koi recorded AI call nahi.</p>'; return; }
  el.innerHTML = `<table><tr><th>#</th><th>Number</th><th>Name</th><th>Status</th><th>Dur</th><th></th></tr>${list.slice(0, 15).map((c) => `
    <tr><td>${c.id}</td><td>${esc(c.number)}</td><td>${esc(c.name || '—')}</td><td><span class="pill">${esc(c.status)}</span></td>
    <td>${fmtDur(c.duration_sec)}</td><td><button class="small" data-view-call="${c.id}">View</button></td></tr>`).join('')}</table>`;
  if ($('#aiBulkSummary')) renderAiBulkSummary();
}
async function viewCallTranscript(callId) {
  const call = cachedCalls.find((c) => c.id === callId);
  activeAiCallId = callId;
  localStorage.setItem('db_ai_call', String(callId));
  lastTranscriptKey = '';
  if (call && $('#aiCallStatus')) updateAiCallStatusUI(call);
  try {
    const items = await api('/api/transcripts?callId=' + callId);
    const mapped = items.map((x) => ({ speaker: x.speaker, text: x.text }));
    lastTranscriptKey = items.map((x) => `${x.id}:${x.text.length}`).join('|');
    renderTranscript(mapped);
    const mini = $('#callTranscript');
    if (mini) mini.innerHTML = mapped.length ? mapped.map((m) => `<div class="msg ${esc(m.speaker)}"><b>${m.speaker === 'caller' ? 'CALLER' : m.speaker === 'ai' ? 'AI' : 'OPERATOR'}</b>${esc(m.text)}</div>`).join('') : '<p class="hint">Is call ke liye koi transcript nahi.</p>';
    if (mapped.length && !$('#tab-ai').hidden) renderTranscript(mapped);
  } catch (e) { toast('Transcript error: ' + e.message); }
}
$('#aiRecordedCalls')?.addEventListener('click', (e) => {
  const b = e.target.closest('[data-view-call]');
  if (b) viewCallTranscript(Number(b.dataset.viewCall));
});

// ---------- call log ----------
function renderCallList(calls) {
  cachedCalls = calls || [];
  const el = $('#callList');
  if (!el) return;
  if (!cachedCalls.length) { el.innerHTML = '<p class="hint">Abhi koi call nahi.</p>'; return; }
  el.innerHTML = `<table><tr><th>#</th><th>Number</th><th>Name</th><th>SIM</th><th>Source</th><th>Status</th><th>Duration</th><th>Time</th><th></th></tr>${cachedCalls.slice(0, 200).map((c) => `
    <tr><td>${c.id}</td><td>${esc(c.number)}</td><td>${esc(c.name || '—')}</td><td>${esc(c.sim_slot || 1)}</td>
    <td>${esc(c.source || 'single')}${c.ai_mode ? ' · AI' : ''}${c.digits ? ' · DTMF ' + esc(c.digits) : ''}</td>
    <td><span class="pill">${esc(c.status)}</span></td><td>${fmtDur(c.duration_sec)}</td><td>${fmtTime(c.created_at)}</td>
    <td><button class="small" data-view-call="${c.id}">View</button></td></tr>`).join('')}</table>`;
}
$('#callList')?.addEventListener('click', (e) => {
  const b = e.target.closest('[data-view-call]');
  if (b) viewCallTranscript(Number(b.dataset.viewCall));
});
$('#callLogExport')?.addEventListener('click', () => {
  if (!cachedCalls.length) return toast('Call log khali hai');
  downloadFile('khansai-call-log.csv', toCsv(['id', 'number', 'name', 'sim_slot', 'source', 'ai_mode', 'status', 'duration_sec', 'digits', 'created_at'],
    cachedCalls.map((c) => [c.id, c.number, c.name, c.sim_slot, c.source, c.ai_mode ? 1 : 0, c.status, c.duration_sec, c.digits, new Date(c.created_at).toISOString()])), 'text/csv;charset=utf-8');
  toast('Call log exported');
});

// ---------- API & webhooks ----------
async function refreshKeys() {
  try {
    cachedKeys = await api('/api/keys');
    const el = $('#apiKeys');
    if (!el) return;
    if (!cachedKeys.length) { el.innerHTML = '<p class="hint">Abhi koi API key nahi — Generate API Key dabayein.</p>'; updateApiDocs(); return; }
    el.innerHTML = `<table><tr><th>Name</th><th>Key</th><th>Status</th><th>Created</th><th></th></tr>${cachedKeys.map((k) => `
      <tr><td>${esc(k.name)}</td><td><code>${esc(k.key)}</code></td><td><span class="pill">${k.active ? 'active' : 'revoked'}</span></td>
      <td>${fmtTime(k.created_at)}</td><td><button class="small" data-copy-key="${esc(k.key)}">Copy</button>
      ${k.active ? `<button class="small" data-revoke-key="${k.id}">Revoke</button>` : ''}</td></tr>`).join('')}</table>`;
    updateApiDocs();
  } catch {}
}
function updateApiDocs() {
  const base = (location.origin && location.origin !== 'null' ? location.origin : 'https://calling.khansirai.cloud');
  if ($('#apiBaseUrl')) $('#apiBaseUrl').textContent = base;
  const active = cachedKeys.find((k) => k.active);
  const key = active?.key || 'YOUR_API_KEY';
  if ($('#apiCurlCall')) $('#apiCurlCall').textContent = `curl -X POST "${base}/api/v1/calls" \\\n  -H "Authorization: Bearer ${key}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"number":"+919876543210","simSlot":1}'`;
  if ($('#apiCurlEnd')) $('#apiCurlEnd').textContent = `curl -X POST "${base}/api/v1/calls/end" \\\n  -H "Authorization: Bearer ${key}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"callId":1}'`;
  if ($('#apiCurlSms')) $('#apiCurlSms').textContent = `curl -X POST "${base}/api/v1/sms/send" \\\n  -H "Authorization: Bearer ${key}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"number":"+919876543210","message":"Hello from Khan Sir AI Bridge","simSlot":1}'`;
  if ($('#apiCurlStatus')) $('#apiCurlStatus').textContent = `curl "${base}/api/v1/status" \\\n  -H "Authorization: Bearer ${key}"`;
}
$('#apiKeyGen')?.addEventListener('click', async () => {
  try {
    const j = await api('/api/keys', { method: 'POST', body: JSON.stringify({ name: $('#apiKeyName').value.trim() || 'Third-party API key' }) });
    $('#apiKeyName').value = '';
    const box = $('#apiKeyBox');
    box.hidden = false;
    box.innerHTML = `<b>New API key (copy now):</b><br><code>${esc(j.key.key)}</code><br><button class="small" data-copy-key="${esc(j.key.key)}">Copy</button>`;
    toast('API key generate ho gayi');
    await refreshKeys();
    updateApiDocs();
  } catch (e) { toast('Error: ' + e.message); }
});
async function handleCopyKey(key) {
  try { await navigator.clipboard.writeText(key); toast('API key copied'); }
  catch { toast('Copy fail — key manually copy karein'); }
}
$('#apiKeys')?.addEventListener('click', async (e) => {
  const copy = e.target.closest('[data-copy-key]');
  if (copy) return handleCopyKey(copy.dataset.copyKey);
  const revoke = e.target.closest('[data-revoke-key]');
  if (revoke) {
    try { await api('/api/keys/' + revoke.dataset.revokeKey, { method: 'DELETE' }); toast('API key revoked'); refreshKeys(); }
    catch (err) { toast('Error: ' + err.message); }
  }
});
$('#apiKeyBox')?.addEventListener('click', (e) => {
  const copy = e.target.closest('[data-copy-key]');
  if (copy) handleCopyKey(copy.dataset.copyKey);
});
$('#webhookSave')?.addEventListener('click', async () => {
  try {
    const j = await api('/api/settings', { method: 'POST', body: JSON.stringify({ webhookUrl: $('#webhookUrl').value.trim() }) });
    settings = j.settings;
    if ($('#webhookResult')) $('#webhookResult').textContent = j.settings.webhookUrl ? 'Webhook saved: ' + j.settings.webhookUrl : 'Webhook URL cleared';
    toast('Webhook saved');
  } catch (e) { toast('Error: ' + e.message); }
});
$('#webhookTestBtn')?.addEventListener('click', async () => {
  try {
    const j = await api('/api/webhook/test', { method: 'POST', body: '{}' });
    if ($('#webhookResult')) $('#webhookResult').textContent = j.ok ? `Test event delivered (HTTP ${j.status})` : `Test failed: ${j.error || 'HTTP ' + j.status}`;
    toast(j.ok ? 'Webhook test delivered' : 'Webhook test failed');
  } catch (e) {
    if ($('#webhookResult')) $('#webhookResult').textContent = 'Test failed: ' + e.message;
    toast('Webhook test failed: ' + e.message);
  }
});

// ---------- audio devices (Step 5) ----------
function persistAudio(key) {
  localStorage.setItem('db_audio_' + key, JSON.stringify(audioState[key]));
  if (key === 'a' && settings?.ai) {
    settings.ai.micDeviceId = audioState.a.input;
    settings.ai.speakerDeviceId = audioState.a.output;
  }
  applyOutputToMedia();
}
function applyOutputToMedia() {
  const out = audioState.q.output;
  const audio = $('#queueAudioPreview');
  if (audio && out && typeof audio.setSinkId === 'function') audio.setSinkId(out).catch(() => {});
}
function fillDeviceSelect(select, devices, kind, saved) {
  const label = kind === 'audioinput' ? 'Input' : 'Output';
  const list = devices.filter((d) => d.kind === kind);
  select.innerHTML = '<option value="">Default / System</option>' + list.map((d, i) =>
    `<option value="${esc(d.deviceId)}">${esc(d.label || `${label} ${i + 1}`)}</option>`).join('');
  if (saved && list.some((d) => d.deviceId === saved)) select.value = saved;
  else select.value = '';
}
async function detectDevices(key, silent = false) {
  const box = deviceBoxes[key];
  if (!box) return [];
  if (!navigator.mediaDevices?.enumerateDevices) {
    box.statusEl.textContent = 'Is browser mein device detection support nahi hai.';
    return [];
  }
  let devices = await navigator.mediaDevices.enumerateDevices();
  if (devices.every((d) => !d.label)) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
      devices = await navigator.mediaDevices.enumerateDevices();
    } catch { /* permission denied: labels may be empty */ }
  }
  fillDeviceSelect(box.inputSel, devices, 'audioinput', audioState[key].input);
  fillDeviceSelect(box.outputSel, devices, 'audiooutput', audioState[key].output);
  audioState[key].input = box.inputSel.value;
  audioState[key].output = box.outputSel.value;
  persistAudio(key);
  const nIn = devices.filter((d) => d.kind === 'audioinput').length;
  const nOut = devices.filter((d) => d.kind === 'audiooutput').length;
  box.statusEl.textContent = `Detected ${nIn} input · ${nOut} output device(s).`;
  if (!silent) toast(`Detected ${nIn} input / ${nOut} output devices`);
  return devices;
}
function pickMatch(devices, kind, regex) {
  const list = devices.filter((d) => d.kind === kind);
  return list.find((d) => regex.test(d.label || '')) || null;
}
async function selectSpecialDevices(key, regex, label) {
  const box = deviceBoxes[key];
  let devices = await detectDevices(key, true);
  if (!box.inputSel.options.length || box.inputSel.options.length <= 1) devices = await detectDevices(key, true);
  const inDev = pickMatch(devices, 'audioinput', regex);
  const outDev = pickMatch(devices, 'audiooutput', regex);
  if (inDev) box.inputSel.value = inDev.deviceId;
  if (outDev) box.outputSel.value = outDev.deviceId;
  audioState[key].input = box.inputSel.value;
  audioState[key].output = box.outputSel.value;
  persistAudio(key);
  if (inDev || outDev) {
    box.statusEl.textContent = `${label}: ${inDev?.label || 'default input'} → ${outDev?.label || 'default output'}`;
    toast(label + ' selected');
  } else {
    box.statusEl.textContent = `${label} device nahi mila — Windows audio settings / VB-Cable check karein.`;
    toast(label + ' device nahi mila');
  }
}
async function testOutputTone(key) {
  const box = deviceBoxes[key];
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return toast('Web Audio support nahi hai');
    if (testToneCtx) { try { await testToneCtx.close(); } catch {} }
    const ctx = new Ctx();
    testToneCtx = ctx;
    const out = audioState[key].output;
    if (out && typeof ctx.setSinkId === 'function') { try { await ctx.setSinkId(out); } catch {} }
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = 440;
    gain.gain.value = 0.08;
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    setTimeout(() => { try { osc.stop(); ctx.close(); } catch {} }, 650);
    box.statusEl.textContent = 'Test tone 440 Hz output device par bheja gaya.';
    toast('Test tone playing…');
  } catch (e) { toast('Tone error: ' + e.message); }
}
async function testMicInput(key) {
  const box = deviceBoxes[key];
  if (!navigator.mediaDevices?.getUserMedia) return toast('Mic access support nahi hai');
  if (micTest) {
    try { micTest.stream.getTracks().forEach((t) => t.stop()); } catch {}
    try { await micTest.ctx.close(); } catch {}
    micTest = null;
    box.meter.style.width = '0%';
    box.statusEl.textContent = 'Mic test stopped.';
    return;
  }
  try {
    const deviceId = audioState[key].input;
    const constraints = { audio: deviceId ? { deviceId: { exact: deviceId } } : true };
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    const src = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    src.connect(analyser);
    micTest = { stream, ctx, analyser, key };
    box.statusEl.textContent = 'Mic test chal raha hai — 5 sec baat karein…';
    const data = new Uint8Array(analyser.frequencyBinCount);
    const started = Date.now();
    const tick = () => {
      if (!micTest || micTest.key !== key) return;
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) { const v = (data[i] - 128) / 128; sum += v * v; }
      const rms = Math.sqrt(sum / data.length);
      const pct = Math.min(100, Math.round(rms * 320));
      box.meter.style.width = pct + '%';
      if (key === 'a' && $('#aiMicLevel')) $('#aiMicLevel').style.width = pct + '%';
      if (Date.now() - started > 5000) {
        try { stream.getTracks().forEach((t) => t.stop()); ctx.close(); } catch {}
        micTest = null;
        box.meter.style.width = '0%';
        if ($('#aiMicLevel')) $('#aiMicLevel').style.width = '0%';
        box.statusEl.textContent = 'Mic test complete.';
        return;
      }
      requestAnimationFrame(tick);
    };
    tick();
  } catch (e) {
    box.statusEl.textContent = 'Mic error: ' + e.message;
    toast('Mic error: ' + e.message);
  }
}
function initAudioBoxes() {
  $$('.device-box').forEach((box) => {
    const key = box.dataset.deviceBox;
    const inputSel = box.querySelector('[data-role="input"]');
    const outputSel = box.querySelector('[data-role="output"]');
    const meter = box.querySelector('[data-role="meter"]');
    const statusEl = box.querySelector('[data-role="device-status"]');
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem('db_audio_' + key) || '{}'); } catch {}
    audioState[key] = { input: saved.input || '', output: saved.output || '' };
    deviceBoxes[key] = { box, inputSel, outputSel, meter, statusEl };
    inputSel.addEventListener('change', () => { audioState[key].input = inputSel.value; persistAudio(key); });
    outputSel.addEventListener('change', () => { audioState[key].output = outputSel.value; persistAudio(key); });
    box.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;
      if (act === 'detect') await detectDevices(key);
      else if (act === 'auto-vb') await selectSpecialDevices(key, /vb[- ]?audio|cable/i, 'VB-Cable');
      else if (act === 'auto-wired') await selectSpecialDevices(key, /wired|usb|headset|earphone|external|trrs/i, 'Wired/USB');
      else if (act === 'test-tone') await testOutputTone(key);
      else if (act === 'test-mic') await testMicInput(key);
    });
  });
}

// ---------- admin / status ----------
function renderAdmin(s, primary) {
  const el = $('#adminStatus');
  if (el) {
    const c = s.counts || {};
    el.innerHTML = `
      <div class="kv-row"><span>Server URL</span><b>${esc(s.serverUrl)}</b></div>
      <div class="kv-row"><span>AI mode</span><b>${esc(s.ai.mode)} (${esc(s.ai.model)})</b></div>
      <div class="kv-row"><span>Rooms / online</span><b>${s.rooms.length} / ${s.rooms.filter((r) => r.online).length}</b></div>
      <div class="kv-row"><span>Queue state</span><b>${esc(s.queueState || 'running')}</b></div>
      <div class="kv-row"><span>SMS state</span><b>${esc(s.smsState || 'running')}</b></div>
      <div class="kv-row"><span>Calls total</span><b>${c.calls || 0}</b></div>
      <div class="kv-row"><span>Queue waiting / done / failed</span><b>${c.waiting || 0} / ${c.queueDone || 0} / ${c.queueFailed || 0}</b></div>
      <div class="kv-row"><span>SMS pending / sent / failed</span><b>${c.smsPending || 0} / ${c.smsSent || 0} / ${c.smsFailed || 0}</b></div>
      <div class="kv-row"><span>Phone</span><b>${primary ? (primary.online ? 'Online · ' + esc(primary.device_name || 'Android') : 'Offline · ' + esc(primary.device_name || 'Android')) : 'No device paired'}</b></div>
      <div class="kv-row"><span>Active calls</span><b>${(s.activeCalls || []).length}</b></div>`;
  }
  const roomsEl = $('#adminRooms');
  if (roomsEl) {
    if (!s.rooms.length) roomsEl.innerHTML = '<p class="hint">No rooms yet.</p>';
    else roomsEl.innerHTML = `<table><tr><th>Room</th><th>Device</th><th>Online</th><th>Paired</th><th>Battery</th><th>Network</th><th>SIMs</th><th>Dialer role</th><th>Headset</th><th>Last seen</th></tr>${s.rooms.map((r) => `
      <tr><td><code>${esc(r.room_id)}</code></td><td>${esc(r.device_name || r.device_model || '—')}</td>
      <td>${r.online ? '<span class="status-ok">● online</span>' : '<span class="status-bad">● offline</span>'}</td>
      <td>${r.paired ? 'yes' : 'no'}</td><td>${r.battery >= 0 ? esc(r.battery) + '%' : '—'}</td>
      <td>${esc(r.network || '—')}</td><td>${r.sim_count || '—'}</td><td>${r.dialer_role ? 'yes' : 'no'}</td>
      <td>${esc(r.headset || '—')}</td><td>${fmtTime(r.last_seen)}</td></tr>`).join('')}</table>`;
  }
}
async function runPhoneTest() {
  const el = $('#phoneTesterResult');
  if (el) el.textContent = 'Running phone test…';
  try {
    const s = await api('/api/status');
    const lines = [];
    lines.push('✓ Server reachable: ' + s.serverUrl);
    lines.push('AI mode: ' + s.ai.mode + (s.ai.model ? ' (' + s.ai.model + ')' : ''));
    const rooms = s.rooms || [];
    if (!rooms.length) {
      lines.push('✗ No room paired — Dialer/APK se pairing code banao.');
    } else {
      for (const r of rooms) {
        lines.push(`${r.online ? '✓' : '✗'} Room ${r.room_id}: ${r.online ? 'ONLINE' : 'OFFLINE'} · paired=${r.paired ? 'yes' : 'no'} · ${r.device_name || r.device_model || 'device'}`);
        if (r.battery >= 0) lines.push(`   battery ${r.battery}% · network ${r.network || '—'} · SIMs ${r.sim_count || '—'}`);
        lines.push(`   dialer role: ${r.dialer_role ? 'yes' : 'no'} · headset: ${r.headset || '—'} · last seen ${fmtTime(r.last_seen)}`);
      }
    }
    lines.push(`Active calls: ${(s.activeCalls || []).length} · Queue: ${s.queueState} · SMS: ${s.smsState}`);
    if (el) el.textContent = lines.join('\n');
    if ($('#adminStatus')) renderAdmin(s, rooms.find((r) => r.online) || rooms[0]);
    toast('Phone test complete');
  } catch (e) {
    if (el) el.textContent = '✗ Test failed: ' + e.message;
    toast('Phone test failed: ' + e.message);
  }
}

// ---------- refresh loop ----------
async function refresh() {
  try {
    if (!settings) await loadSettings();
    const s = await api('/api/status');
    lastStatus = s;
    const onlineRooms = s.rooms.filter((r) => r.online);
    const primary = s.rooms.find((r) => r.room_id === currentRoom && r.online) || onlineRooms[0] || s.rooms.find((r) => r.room_id === currentRoom) || s.rooms[0];
    if (!currentRoom && s.rooms[0]) { currentRoom = s.rooms[0].room_id; localStorage.setItem('db_room', currentRoom); }
    if ($('#connBadge')) $('#connBadge').textContent = `Rooms: ${s.rooms.length} · Online: ${onlineRooms.length} · Waiting: ${s.counts.waiting}`;
    if ($('#dialerRoomBadge')) $('#dialerRoomBadge').textContent = currentRoom ? 'Room ' + currentRoom : 'No room';
    const phoneBadge = $('#phoneBadge');
    if (phoneBadge) {
      if (primary) {
        phoneBadge.textContent = primary.online ? `🟢 Phone online${primary.battery >= 0 ? ' · ' + primary.battery + '%' : ''}` : '⚪ Phone offline';
        phoneBadge.classList.toggle('online', primary.online);
      } else { phoneBadge.textContent = '⚪ Phone offline'; phoneBadge.classList.remove('online'); }
    }
    if ($('#sidePhone')) $('#sidePhone').textContent = primary
      ? (primary.online ? `🟢 Phone online · ${primary.device_model || primary.device_name || 'Android'}` : '⚪ Phone offline')
      : '⚪ No phone paired';
    if ($('#sideMeta')) $('#sideMeta').textContent = primary
      ? `Room ${primary.room_id} · SIM ${primary.sim_count || '?'} · ${primary.network || 'network ?'} · ${primary.battery >= 0 ? primary.battery + '%' : 'battery ?'}`
      : 'Pairing code banao aur phone connect karo';
    if ($('#aiDialerWarn')) {
      const w = $('#aiDialerWarn');
      const needRole = primary && !primary.dialer_role;
      w.hidden = !needRole;
      if (needRole) w.innerHTML = '⚠ <b>Phone par Default Phone App set nahi hai</b> (dialer role: no). Khan Sir\'s AI Academy app kholo → <b>Default Phone App</b> button dabao → app select karo. Warna call ke waqt auto Speaker ON aur in-call keypad kaam nahi karega.';
    }
    if ($('#aiMode')) {
      const mode = s.ai?.mode || 'manual';
      const label = mode === 'groq' ? 'Groq' : mode === 'openrouter' ? 'OpenRouter' : 'Manual';
      $('#aiMode').textContent = mode === 'manual'
        ? 'AI: Manual — GROQ_API_KEY / OPENROUTER_API_KEY not set'
        : `AI: ${label} (${s.ai.model})`;
    }
    if ($('#queueStatePill')) $('#queueStatePill').textContent = s.queueState || 'running';
    if ($('#smsStatePill')) $('#smsStatePill').textContent = s.smsState || 'running';
    if (settings) {
      if (settings.queue) settings.queue.state = s.queueState || settings.queue.state;
      if (settings.sms) settings.sms.state = s.smsState || settings.sms.state;
    }
    renderRooms(s.rooms);

    const calls = await api('/api/calls?limit=300');
    renderCallList(calls);
    renderAiRecorded(calls);

    const queue = await api('/api/queue');
    cachedQueue = queue;
    renderQueue(queue, s.queueState);
    renderAiBulkSummary();
    handleQueueAudioPlayback(queue, calls, s.queueState);
    updateAiLiveStatus(calls);

    const smsRows = await api('/api/sms?limit=1000');
    renderSms(smsRows);
    updateSmsBulkProgress(smsRows);

    renderAdmin(s, primary);

    const activeTab = $('nav button.active')?.dataset.tab;
    if (activeTab === 'ivr') refreshIvrEvents();
    if (activeTab === 'api') refreshKeys();
    if (activeTab === 'queue' || activeTab === 'ivr') refreshKeypad();
  } catch (e) {
    if ($('#connBadge')) $('#connBadge').textContent = 'Server error: ' + e.message;
  }
}

// ---------- init ----------
let deviceBoxes = {};
initAudioBoxes();
renderTranscript(history);
loadSettings().then((s) => {
  if (!history.length && s.ai?.openingGreeting) {
    history = [{ speaker: 'ai', text: s.ai.openingGreeting }];
    renderTranscript(history);
  }
  updateSmsCounts();
}).catch(() => {});
refresh();
setInterval(refresh, 4000);
refreshKeys();
refreshKeypad();
refreshIvrEvents();

// expose for inline/legacy use if needed
window.useRoom = useRoom;
window.viewCallTranscript = viewCallTranscript;
