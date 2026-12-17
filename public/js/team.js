// The hearing teammate's view: hear and read the Deaf engineer's signing,
// speak or type back.
import { $, api, roomFromUrl, followRoom, uploadClip, waitFor, esc, clock, toast, SOURCE_LABEL } from './common.js';

const room = roomFromUrl();
if (!room) location.href = '/';
let voiceOn = false;
const queue = []; let speaking = false;

api(`/api/rooms/${room}`).then((r) => { $('#roomTitle').textContent = r.title; }).catch(() => { $('#roomTitle').textContent = 'Room not found'; });
$('#name').value = localStorage.getItem('signoncall.team.name') || 'Sam';
$('#name').onchange = () => localStorage.setItem('signoncall.team.name', $('#name').value.trim() || 'Sam');

$('#voiceBtn').onclick = () => {
  voiceOn = !voiceOn;
  $('#voiceBtn').textContent = voiceOn ? 'Turn off voice' : 'Turn on voice';
  $('#voicePill').className = `pill ${voiceOn ? 'live' : 'off'}`;
  $('#voicePill').textContent = voiceOn ? 'Voice on' : 'Voice off';
  if (voiceOn) speakNext();
};

async function speak(text) {
  const r = await api('/api/speech', { json: { text, voice: $('#voiceSel').value }, raw: true });
  const url = URL.createObjectURL(await r.blob());
  const a = new Audio(url);
  a.onplay = () => (window.__marks ||= []).push({ k: 'tts', t: Date.now(), text });
  await new Promise((res) => { a.onended = res; a.onerror = res; a.play().catch(res); });
  URL.revokeObjectURL(url);
}
async function speakNext() {
  if (speaking || !voiceOn || !queue.length) return;
  speaking = true;
  try { await speak(queue.shift()); } catch (e) { toast(e.message); }
  speaking = false; speakNext();
}

async function post(text, source) {
  await api(`/api/rooms/${room}/events`, { json: { kind: 'message', role: 'hearing', author: $('#name').value.trim() || 'Sam', source, text } });
}
async function sendTyped() {
  const t = $('#msg').value.trim(); if (!t) return;
  $('#msg').value = '';
  try { await post(t, 'typed'); } catch (e) { toast(e.message); }
}
$('#send').onclick = sendTyped;
$('#msg').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendTyped(); });

// Push to talk: record, upload, transcribe with Sign-Speak, post.
let rec = null; let chunks = [];
async function pttDown() {
  if (rec) return;
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true });
    chunks = [];
    const type = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : 'audio/mp4';
    rec = new MediaRecorder(s, { mimeType: type });
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.onstop = async () => {
      s.getTracks().forEach((t) => t.stop());
      const blob = new Blob(chunks, { type }); rec = null;
      $('#ptt').setAttribute('aria-pressed', 'false');
      try {
        $('#pttStatus').textContent = 'Transcribing…';
        const fileId = await uploadClip(blob);
        const t = await api('/api/transcribe', { json: { file_id: fileId, room } });
        const r = await waitFor(`/api/transcribe/${t.id}`);
        if (r.status !== 'completed' || !r.text.trim()) throw new Error(r.error || 'nothing heard');
        $('#pttStatus').textContent = '';
        api(`/api/files/${fileId}`, { method: 'DELETE' }).catch(() => {});
        await post(r.text.trim(), 'voice');
      } catch (e) { $('#pttStatus').textContent = e.message; }
    };
    rec.start(250);
    $('#ptt').setAttribute('aria-pressed', 'true');
    $('#pttStatus').textContent = 'Listening… let go to send.';
  } catch (e) { toast(e.message); }
}
function pttUp() { if (rec && rec.state === 'recording') rec.stop(); }
$('#ptt').addEventListener('pointerdown', pttDown);
$('#ptt').addEventListener('pointerup', pttUp);
$('#ptt').addEventListener('pointerleave', pttUp);
$('#ptt').addEventListener('keydown', (e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); pttDown(); } });
$('#ptt').addEventListener('keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') pttUp(); });

followRoom(room, (e, history) => {
  const li = document.createElement('li');
  const [label, cls] = SOURCE_LABEL[e.source] || [e.kind, 'typed'];
  const deaf = e.role === 'deaf';
  if (deaf) li.className = 'msg-deaf';
  const how = deaf && e.source.startsWith('asl') ? ` · signed in ASL, read by Sign-Speak${e.meta?.edited ? ', fixed by them' : ', checked by them'}` : '';
  li.innerHTML = `<div class="meta"><span class="who">${esc(e.kind === 'alert' ? 'Monitoring' : e.author)}</span><span class="src ${cls}">${label}</span><span>${clock(e.ts)}${how}</span></div><div>${esc(e.kind === 'alert' ? e.text : e.text)}</div>`;
  if (deaf && e.kind === 'message') {
    const b = document.createElement('button'); b.className = 'btn small ghost'; b.textContent = 'Play voice';
    b.onclick = () => speak(e.text).catch((err) => toast(err.message));
    const d = document.createElement('div'); d.className = 'actions'; d.appendChild(b); li.appendChild(d);
    if (!history) { queue.push(e.text); speakNext(); }
  }
  $('#timeline').prepend(li);
});
