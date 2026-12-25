const $ = (s) => document.querySelector(s);
let currentRoom = localStorage.getItem('db_room') || '';
let history = JSON.parse(localStorage.getItem('db_history') || '[]');
let lastCallId = null;

function tok() { return $('#adminToken').value || localStorage.getItem('db_admin') || ''; }
const saveToken = (e) => { localStorage.setItem('db_admin', e.target.value); refresh(); };
$('#adminToken').addEventListener('change', saveToken);
$('#adminToken').addEventListener('input', saveToken);
$('#adminToken').value = localStorage.getItem('db_admin') || '';

async function api(path, opts = {}) {
  const r = await fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', 'x-admin-token': tok(), ...(opts.headers || {}) },
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
  return j;
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

document.querySelectorAll('nav button').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('nav button').forEach((x) => x.classList.remove('active'));
  b.classList.add('active');
  document.querySelectorAll('.panel').forEach((p) => (p.hidden = true));
  $('#tab-' + b.dataset.tab).hidden = false;
  refresh();
}));

$('#pairBtn').addEventListener('click', async () => {
  try {
    const j = await api('/api/pairing', { method: 'POST', body: '{}' });
    currentRoom = j.roomId; localStorage.setItem('db_room', j.roomId);
    $('#pairBox').hidden = false;
    $('#srvUrl').textContent = j.serverUrl;
    $('#roomId').textContent = j.roomId;
    $('#pairCode').textContent = j.pairingCode;
    refresh();
  } catch (e) { alert('Error: ' + e.message); }
});

$('#callBtn').addEventListener('click', async () => {
  if (!currentRoom) return alert('Pehle pairing code banao (neeche Pair Android APK)');
  const j = await api('/api/calls', { method: 'POST', body: JSON.stringify({ roomId: currentRoom, number: $('#callNumber').value.trim(), name: $('#callName').value.trim(), simSlot: Number($('#callSim').value) }) });
  lastCallId = j.callId; alert('Call bhej di gayi hai phone ko (callId ' + j.callId + ')');
  refresh();
});
$('#endBtn').addEventListener('click', async () => {
  await api('/api/calls/end', { method: 'POST', body: JSON.stringify({ roomId: currentRoom, callId: lastCallId }) });
  alert('End-call command bheja gaya');
});

$('#queueBtn').addEventListener('click', async () => {
  if (!currentRoom) return alert('Pehle pairing code banao');
  const j = await api('/api/queue/bulk', { method: 'POST', body: JSON.stringify({
    roomId: currentRoom, numbersText: $('#queueNumbers').value, simSlot: Number($('#qSim').value),
    delaySec: Number($('#qDelay').value), ringTimeoutSec: Number($('#qRing').value), maxDurationSec: Number($('#qMax').value),
  }) });
  alert(j.added + ' numbers queue mein add ho gaye');
  refresh();
});

$('#smsBtn').addEventListener('click', async () => {
  if (!currentRoom) return alert('Pehle pairing code banao');
  await api('/api/sms', { method: 'POST', body: JSON.stringify({ roomId: currentRoom, number: $('#smsNumber').value.trim(), message: $('#smsText').value }) });
  alert('SMS job phone ko bhej di gayi'); refresh();
});

function speak(text) {
  if (!('speechSynthesis' in window)) return alert('Is browser mein TTS nahi hai');
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text.replace(/\[[a-z]+\]/gi, ''));
  u.lang = /[\u0900-\u097F]/.test(text) ? 'hi-IN' : 'hi-IN';
  u.rate = 1.0;
  speechSynthesis.speak(u);
}
function renderTranscript(items) {
  $('#transcript').innerHTML = items.map((m) =>
    `<div class="msg ${esc(m.speaker)}"><b>${esc(m.speaker === 'caller' ? 'CALLER' : m.speaker === 'ai' ? 'Khan Sir AI Bridge' : 'OPERATOR')}</b>${esc(m.text)}</div>`).join('');
  $('#transcript').scrollTop = 1e9;
}
function pushHistory(speaker, text) {
  history.push({ speaker, text }); localStorage.setItem('db_history', JSON.stringify(history.slice(-40)));
  renderTranscript(history);
  if (currentRoom) api('/api/transcripts', { method: 'POST', body: JSON.stringify({ roomId: currentRoom, callId: lastCallId, speaker, text }) }).catch(() => {});
}

$('#aiReplyBtn').addEventListener('click', async () => {
  const text = $('#callerText').value.trim(); if (!text) return;
  pushHistory('caller', text); $('#callerText').value = '';
  try {
    const j = await api('/api/ai/reply', { method: 'POST', body: JSON.stringify({
      transcript: text, history, systemPrompt: $('#aiPrompt').value, greeting: $('#aiGreeting').value, roomId: currentRoom, callId: lastCallId,
    }) });
    if (j.reply) { pushHistory('ai', j.reply); speak(j.reply); }
    else if (j.mode === 'manual') alert('Server pe OPENROUTER_API_KEY set nahi hai — Manual reply box se jawab bolo, ya server env mein key lagao (Khan Sir's AI Academy AI auto-reply ke liye key zaroori hai).');
    else alert('AI error: ' + (j.detail || j.mode));
  } catch (e) { alert('Error: ' + e.message); }
});
$('#sayBtn').addEventListener('click', () => { const t = $('#manualReply').value.trim(); if (t) { pushHistory('operator', t); speak(t); } });

$('#micBtn').addEventListener('click', () => {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return alert('Mic recognition is browser mein nahi hai (Chrome use karo)');
  const rec = new SR(); rec.lang = 'hi-IN'; rec.interimResults = false;
  rec.onresult = (e) => { $('#callerText').value = e.results[0][0].transcript; };
  rec.onerror = (e) => alert('Mic error: ' + e.error);
  rec.start();
});

function table(rows, cols) {
  if (!rows.length) return '<p class="hint">Abhi kuch nahi hai.</p>';
  return '<table><tr>' + cols.map((c) => `<th>${c[1]}</th>`).join('') + '</tr>' +
    rows.map((r) => '<tr>' + cols.map((c) => `<td>${esc(r[c[0]])}</td>`).join('') + '</tr>').join('') + '</table>';
}

async function refresh() {
  try {
    const s = await api('/api/status');
    const online = s.rooms.filter((r) => r.online).length;
    $('#connBadge').textContent = `Rooms: ${s.rooms.length} · Online: ${online} · Waiting: ${s.counts.waiting}`;
    $('#aiMode').textContent = s.ai.mode === 'openrouter'
      ? `AI mode: OpenRouter (${s.ai.model}) — key server pe set hai.`
      : 'AI mode: Manual — OPENROUTER_API_KEY server env mein set karne se automatic AI reply chalega.';
    $('#rooms').innerHTML = s.rooms.map((r) =>
      `<div class="card"><b>Room ${esc(r.room_id)}</b> — ${r.online ? '🟢 online' : '⚪ offline'} · paired: ${r.paired ? 'yes' : 'no'} <button onclick="localStorage.setItem('db_room','${esc(r.room_id)}');currentRoom='${esc(r.room_id)}';alert('Room set: ${esc(r.room_id)}')">Use this room</button></div>`).join('');
    if (!currentRoom && s.rooms[0]) { currentRoom = s.rooms[0].room_id; localStorage.setItem('db_room', currentRoom); }
    $('#callList').innerHTML = table(await api('/api/calls'), [['id', '#'], ['number', 'Number'], ['name', 'Name'], ['status', 'Status'], ['duration_sec', 'Duration (s)'], ['source', 'Source']]);
    $('#queueList').innerHTML = table(await api('/api/queue'), [['id', '#'], ['number', 'Number'], ['name', 'Name'], ['status', 'Status']]);
    $('#smsList').innerHTML = table(await api('/api/sms'), [['number', 'Number'], ['message', 'Message'], ['direction', 'Dir'], ['status', 'Status']]);
  } catch (e) { $('#connBadge').textContent = 'Server error: ' + e.message; }
}
renderTranscript(history);
refresh(); setInterval(refresh, 4000);
if (history.length === 0 && $('#aiGreeting').value) pushHistory('ai', $('#aiGreeting').value);
