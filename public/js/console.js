// The Deaf on-call engineer's console.
import { $, api, roomFromUrl, followRoom, signedVideoUrl, uploadClip, waitFor, esc, clock, toast, settings, sampleStream, SOURCE_LABEL } from './common.js';
import { LiveSession } from './rt.js';

const room = roomFromUrl();
// Timestamps of key moments, read by scripts/record-demo.mjs to line up audio.
const mark = (k) => (window.__marks ||= []).push({ k, t: Date.now() });
if (!room) location.href = '/';
const S = settings({ name: 'Alex', avatar: 'v2-subject-2', model: 'iris.5.glance', speed: 1, text: 18, handsFree: true, helpImprove: false, pageFmt: 'both' });
const BG = '#F3EFE6';

// ---------- sample alerts (sent through the real webhook endpoint) ----------
const SAMPLE_ALERTS = {
  checkout: { // Alertmanager webhook format
    receiver: 'sign-on-call', status: 'firing',
    alerts: [{ status: 'firing', labels: { alertname: 'CheckoutHighErrorRate', service: 'chk-svc', severity: 'critical' },
      annotations: { summary: '5xx error rate is 23% on chk-svc for 5m', description: 'p99 latency 4.2s. Started after deploy 2026.12.17-0207.' },
      startsAt: new Date().toISOString() }],
  },
  db: { title: 'PaymentsDBHighCPU', service: 'pay-db-01', severity: 'warning', summary: 'CPU at 95% for 10m on pay-db-01', description: 'Slow queries are piling up.' },
  cert: { payload: { summary: 'TLS certificate for edge-gw expires in 6h', source: 'edge-gw', severity: 'warning' }, event_action: 'trigger' },
  resolved: { receiver: 'sign-on-call', status: 'resolved', alerts: [{ status: 'resolved', labels: { alertname: 'CheckoutHighErrorRate', service: 'chk-svc', severity: 'critical' }, annotations: { summary: 'Checkout errors back to normal' } }] },
};

// ---------- page setup ----------
document.documentElement.style.setProperty('--text', `${S.text}px`);
$('#smaller').onclick = () => { S.text = Math.max(15, S.text - 1); document.documentElement.style.setProperty('--text', `${S.text}px`); };
$('#bigger').onclick = () => { S.text = Math.min(26, S.text + 1); document.documentElement.style.setProperty('--text', `${S.text}px`); };
$('#teamLink').href = `/team.html?room=${room}`;
$('#hookUrl').textContent = `${location.origin}/api/rooms/${room}/alerts`;
$('#handsFree').checked = S.handsFree; $('#modelSel').value = S.model; $('#avatarSel').value = S.avatar; $('#helpImprove').checked = S.helpImprove;
$('#handsFree').onchange = (e) => { S.handsFree = e.target.checked; if (live.state !== 'off') toast('Leave and rejoin the bridge to change this.'); };
$('#modelSel').onchange = (e) => { S.model = e.target.value; if (live.state !== 'off') toast('Leave and rejoin the bridge to change the model.'); };
$('#avatarSel').onchange = (e) => { S.avatar = e.target.value; };
$('#helpImprove').onchange = (e) => { S.helpImprove = e.target.checked; };
$('#pageFmt').value = S.pageFmt;
$('#pageFmt').onchange = (e) => { S.pageFmt = e.target.value; toast(S.pageFmt === 'english' ? 'New pages show English first; tap Watch in ASL for the video.' : 'New pages show the ASL video first.'); };

let roomInfo = null;
api(`/api/rooms/${room}`).then((r) => {
  roomInfo = r;
  $('#roomTitle').textContent = r.title;
  document.title = `${r.title} · Sign On-Call`;
  $('#glossary').value = Object.entries(r.glossary || {}).map(([k, v]) => `${k} = ${v}`).join('\n');
}).catch(() => { $('#roomTitle').textContent = 'Room not found'; });

$('#saveGlossary').onclick = async () => {
  const g = {};
  for (const line of $('#glossary').value.split('\n')) {
    const [k, ...rest] = line.split('='); const v = rest.join('=').trim();
    if (k && k.trim() && v) g[k.trim()] = v;
  }
  try { await api(`/api/rooms/${room}`, { method: 'PATCH', json: { glossary: g } }); toast('Team words saved. New pages use them.'); }
  catch (e) { toast(e.message); }
};

$('#sendAlert').onclick = async () => {
  $('#sendAlert').disabled = true;
  try { await api(`/api/rooms/${room}/alerts`, { json: SAMPLE_ALERTS[$('#sampleAlert').value] }); }
  catch (e) { toast(e.message); }
  finally { $('#sendAlert').disabled = false; }
};

// ---------- media sources ----------
let camStream = null; let camSample = null; let audioStream = null; let audioSample = null;

async function getCamera() {
  stopCamera();
  const v = $('#camSel').value;
  if (v === 'camera') {
    camStream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
    $('#meBox').classList.remove('sample'); $('#meTag').textContent = 'You';
    $('#sampleNote').hidden = true;
  } else {
    camSample = await sampleStream(v, { muted: true });
    camStream = new MediaStream(camSample.stream.getVideoTracks());
    $('#meBox').classList.add('sample');
    $('#meTag').textContent = 'Sample clip as camera';
    $('#sampleNote').hidden = false;
    $('#sampleNote').textContent = v.includes('human')
      ? 'Camera input is a public-domain USDA ASL video (a human signer, food-safety topic), not a live person.'
      : 'Camera input is a Sign-Speak avatar clip of the reply, not a live person. Pick "My camera" to sign yourself.';
    camSample.el.onended = () => {
      $('#meTag').textContent = 'Sample clip ended';
      // A clip can stop mid-sign; make sure its last sentence is finalised.
      setTimeout(() => { if (signingNow && live.state === 'live') live.slrStop(); }, 2500);
    };
  }
  $('#meVideo').srcObject = camStream; $('#meEmpty').hidden = true;
  return camStream.getVideoTracks()[0];
}
function stopCamera() {
  if (camSample) { camSample.el.pause(); camSample.el.remove(); camSample = null; }
  if (camStream) { camStream.getTracks().forEach((t) => t.stop()); camStream = null; }
}

async function getAudio() {
  stopAudio();
  const v = $('#audioSel').value;
  if (v === 'off') return null;
  if (v === 'mic') audioStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  else if (v === 'tab') {
    // Chrome lets you share a tab's audio: pick the meeting tab and tick "share tab audio".
    const s = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    s.getVideoTracks().forEach((t) => t.stop());
    if (!s.getAudioTracks().length) { toast('No tab audio shared. Tick "Share tab audio" next time.'); return null; }
    audioStream = new MediaStream(s.getAudioTracks());
  } else {
    audioSample = await sampleStream(v, { muted: false });
    audioSample.el.addEventListener('play', () => mark(`sample:${v.split('/').pop()}`));
    audioSample.el.volume = 0.0001; // quiet on this device, full level into the session
    audioStream = new MediaStream(audioSample.stream.getAudioTracks());
  }
  return audioStream.getAudioTracks()[0] || null;
}
function stopAudio() {
  if (audioSample) { audioSample.el.pause(); audioSample.el.remove(); audioSample = null; }
  if (audioStream) { audioStream.getTracks().forEach((t) => t.stop()); audioStream = null; }
}

// Sample clips start over once the session is admitted, so nothing is missed
// while waiting for a slot.
function replaySamples() {
  for (const smp of [camSample, audioSample]) if (smp) { smp.el.currentTime = 0; smp.el.play().catch(() => {}); }
  if (camSample) $('#meTag').textContent = 'Sample clip as camera';
}

// ---------- live bridge ----------
const live = new LiveSession({ onEvent, onState, onAvatar: (stream) => { $('#avatarVideo').srcObject = stream; $('#avatarEmpty').hidden = true; } });

function onState(s, detail) {
  const pill = $('#livePill');
  const map = { off: ['off', 'Bridge: not joined'], connecting: ['wait', 'Bridge: connecting'], waiting: ['wait', detail ? `Bridge: waiting (${detail} in line)` : 'Bridge: waiting for a slot'], live: ['live', 'Bridge: live'], ended: ['off', 'Bridge: ended'], error: ['err', `Bridge: ${detail || 'error'}`] };
  const [cls, text] = map[s] || map.off;
  pill.className = `pill ${cls}`; pill.textContent = text;
  $('#joinBtn').textContent = s === 'off' || s === 'ended' || s === 'error' ? 'Join bridge' : 'Leave bridge';
  $('#manualBtn').hidden = !(s === 'live' && !S.handsFree);
  if (s === 'live') { flushSignQueue(); replaySamples(); }
  if (s === 'ended' || s === 'error') { stopCamera(); stopAudio(); }
}

$('#joinBtn').onclick = async () => {
  if (!['off', 'ended', 'error'].includes(live.state)) { await live.stop(); stopCamera(); stopAudio(); $('#avatarEmpty').hidden = false; return; }
  try {
    const videoTrack = await getCamera();
    const audioTrack = await getAudio();
    await live.start({ avatar: S.avatar, color: BG, model: S.model, handsFree: S.handsFree, videoTrack, audioTrack });
  } catch (e) { toast(e.message || 'Could not join'); onState('error', e.message); }
};

$('#camSel').onchange = async () => { if (live.pc) { try { await live.setVideo(await getCamera()); if (live.state === 'live' && camSample) camSample.el.play().catch(() => {}); } catch (e) { toast(e.message); } } };
$('#audioSel').onchange = async () => { if (live.pc) { try { await live.setAudio(await getAudio()); if (live.state === 'live' && audioSample) audioSample.el.play().catch(() => {}); } catch (e) { toast(e.message); } } };

// Manual mode (hands-free off): Space starts and stops.
let manualOn = false;
function toggleManual() {
  if (live.state !== 'live') return;
  if (S.handsFree) { if (signingNow) live.slrStop(); return; }
  manualOn = !manualOn;
  if (manualOn) live.slrStart(); else live.slrStop();
  $('#manualBtn').innerHTML = manualOn ? 'Done signing <span class="kbd">Space</span>' : 'Start signing <span class="kbd">Space</span>';
}
$('#manualBtn').onclick = toggleManual;

let signingNow = false; const recentAsr = []; let asrBuf = []; let asrTimer = null;
function onEvent(e) {
  (window.__events ||= []).push(e.type + (e.text ? `: ${e.text}` : e.state ? `: ${e.state}` : ''));
  switch (e.type) {
    case 'sign_activity_detection.activity':
    case 'hotsign.activity': {
      const on = e.state === 'signing';
      $('#sadPill').className = `pill sq ${on ? 'live' : 'off'}`;
      $('#sadPill').textContent = on ? 'Signing seen' : 'Not signing';
      $('#signing').classList.toggle('active', on);
      signingNow = on;
      if (S.handsFree) { $('#manualBtn').hidden = !on; $('#manualBtn').innerHTML = 'Done signing <span class="kbd">Space</span>'; }
      break;
    }
    case 'slr.started': $('#signing').classList.add('active'); signingNow = true; break;
    case 'slr.transcript.delta': {
      const segs = e.segments || [];
      $('#signing').innerHTML = segs.length
        ? segs.map((s) => `<span class="${s.status === 'final' ? 'final' : 'tentative'}">${esc(s.text)}</span>`).join(' ')
        : `<span class="tentative">${esc(e.text)}</span>`;
      break;
    }
    case 'slr.transcript.done':
      signingNow = false;
      if (S.handsFree) $('#manualBtn').hidden = true;
      $('#signing').classList.remove('active');
      $('#signing').innerHTML = '<span class="tentative">Check the text below, then post it.</span>';
      if ((e.text || '').trim()) addReview({ text: e.text.trim(), segments: e.segments || [], confidence: e.confidence, source: 'asl-live' });
      break;
    case 'asr.transcript.delta':
      showCaption('Bridge audio', e.text); break;
    case 'asr.transcript.done':
      if ((e.text || '').trim()) {
        asrBuf.push(e.text.trim());
        recentAsr.push(e.text.trim()); if (recentAsr.length > 20) recentAsr.shift();
        showCaption('Bridge audio', asrBuf.join(' '));
        // Speech arrives in short pieces; post one line after a pause.
        clearTimeout(asrTimer);
        asrTimer = setTimeout(() => {
          const text = asrBuf.join(' ').replace(/\b([ap])\. M\./gi, '$1.m.'); asrBuf = [];
          api(`/api/rooms/${room}/events`, { json: { kind: 'message', role: 'hearing', author: 'Bridge audio', source: 'voice', text, meta: { bridge: true } } }).catch(() => {});
        }, 2500);
      }
      break;
    case 'slg.render.started':
      // Speech from the bridge is signed automatically; keep its caption as is.
      if (e.text && !recentAsr.some((t) => t.includes(e.text) || e.text.includes(t))) showCaption('Avatar is signing', e.text);
      break;
    case 'error':
      if (e.error?.message) toast(`Sign-Speak: ${e.error.message}`);
      break;
  }
}

function showCaption(who, text) {
  const c = $('#caption');
  c.classList.remove('empty');
  c.innerHTML = `<span class="who">${esc(who)}</span>${esc(text)}`;
}

// ---------- review before posting ----------
function addReview({ text, segments = [], confidence = null, source, captions = null }) {
  const box = document.createElement('div');
  box.className = 'review';
  const low = typeof confidence === 'number' && confidence < 0.45;
  const id = `rv${Date.now()}`;
  box.innerHTML = `
    <label for="${id}">${source === 'asl-video' ? 'From your ASL clip' : 'From your signing'}: check it, fix it if needed</label>
    <textarea id="${id}">${esc(text)}</textarea>
    <div class="row">
      <button class="btn primary" data-act="post">Post to team <span class="kbd">Enter</span></button>
      <button class="btn" data-act="drop">Discard <span class="kbd">Esc</span></button>
      <span class="conf ${low ? 'low' : ''}">${typeof confidence === 'number' ? (low ? 'Low confidence: please check' : 'Confidence ok') : ''}</span>
    </div>`;
  const ta = box.querySelector('textarea');
  const post = async () => {
    const final = ta.value.trim();
    if (!final) return drop();
    const edited = final !== text;
    box.remove();
    try {
      await api(`/api/rooms/${room}/events`, { json: { kind: 'message', role: 'deaf', author: S.name, source, text: final, meta: { confidence: confidence ?? undefined, edited, original: edited ? text : undefined, captions: captions || undefined } } });
      if (S.helpImprove && segments.length) sendFeedback(segments, edited ? final : null);
    } catch (e) { toast(e.message); }
  };
  const drop = () => box.remove();
  box.querySelector('[data-act=post]').onclick = post;
  box.querySelector('[data-act=drop]').onclick = drop;
  ta.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); post(); }
    if (ev.key === 'Escape') { ev.preventDefault(); drop(); }
  });
  $('#reviews').prepend(box);
  // Don't steal focus from someone typing; otherwise jump to the review.
  const busy = ['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName) && document.activeElement !== document.body;
  if (!busy) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
  else toast('Your signing is ready to check, above.');
}

async function sendFeedback(segments, correction) {
  // "correction" is what one segment should have said. With one segment we
  // can say that exactly; with several we rate them and put the full fixed
  // sentence in a comment instead of guessing which part was wrong.
  const ids = segments.map((s) => s.id).filter((x) => /^seg_/.test(x || ''));
  for (const id of ids) {
    let json;
    if (!correction) json = { segment_id: id, rating: 'good' };
    else if (ids.length === 1) json = { segment_id: id, rating: 'bad', correction };
    else json = { segment_id: id, rating: 'bad', comment: `The signer fixed the whole utterance to: ${correction}`.slice(0, 300) };
    api('/api/feedback', { json }).catch(() => {});
  }
}

// ---------- typing ----------
async function postTyped() {
  const t = $('#typeBox').value.trim(); if (!t) return;
  $('#typeBox').value = '';
  try { await api(`/api/rooms/${room}/events`, { json: { kind: 'message', role: 'deaf', author: S.name, source: 'typed', text: t } }); }
  catch (e) { toast(e.message); }
}
$('#typeSend').onclick = postTyped;
$('#typeBox').addEventListener('keydown', (e) => { if (e.key === 'Enter') postTyped(); });

// ---------- recorded / uploaded ASL clips (REST translation) ----------
let rec = null; let recChunks = [];
$('#recBtn').onclick = async () => {
  if (rec) { rec.stop(); return; }
  try {
    const stream = camStream && camStream.active ? camStream : new MediaStream([await getCamera()]);
    recChunks = [];
    const type = MediaRecorder.isTypeSupported('video/webm;codecs=vp8') ? 'video/webm;codecs=vp8' : 'video/mp4';
    rec = new MediaRecorder(new MediaStream(stream.getVideoTracks()), { mimeType: type });
    rec.ondataavailable = (e) => e.data.size && recChunks.push(e.data);
    rec.onstop = () => { const blob = new Blob(recChunks, { type: type.split(';')[0] }); rec = null; $('#recBtn').textContent = 'Record an ASL clip'; translateClip(blob); };
    rec.start(500);
    $('#recBtn').textContent = 'Stop and translate';
    $('#clipStatus').textContent = 'Recording…';
    setTimeout(() => { if (rec && rec.state === 'recording') rec.stop(); }, 90000);
  } catch (e) { toast(e.message); }
};
$('#clipFile').onchange = (e) => { const f = e.target.files[0]; if (f) translateClip(f); e.target.value = ''; };
$('#sampleClipBtn').onclick = async () => {
  const blob = await (await fetch('/samples/human-usda.mp4')).blob();
  translateClip(new Blob([blob], { type: 'video/mp4' }), 'Sample: USDA public-domain clip (food safety, real signer)');
};

async function translateClip(blob, label = 'Your clip') {
  const st = $('#clipStatus');
  try {
    st.textContent = `${label}: uploading…`;
    const fileId = await uploadClip(blob);
    st.textContent = `${label}: translating with IRIS 5 Gaze…`;
    const t = await api('/api/translate', { json: { file_id: fileId, room, model: 'iris.5.gaze' } });
    const r = await waitFor(`/api/translate/${t.id}`, { every: 2000 });
    if (r.status !== 'completed') throw new Error(r.error || 'translation failed');
    st.textContent = `${label}: done.`;
    api(`/api/files/${fileId}`, { method: 'DELETE' }).catch(() => {}); // don't keep people's video
    addReview({ text: r.text, segments: r.segments, source: 'asl-video', captions: r.captions });
  } catch (e) { st.textContent = `${label}: ${e.message}`; }
}

// ---------- timeline, pages, signing teammates' words ----------
const signQueue = [];
function flushSignQueue() { while (signQueue.length && live.state === 'live') live.sign(signQueue.shift()); }
const acked = new Set();
let lastAlert = null;

function sevClass(e) {
  if (e.meta?.status === 'resolved') return 'resolved';
  return /crit|page|high|p1|sev1|error/i.test(e.meta?.severity || '') ? 'urgent' : 'warning';
}

async function attachVideo(container, genId, { autoplay = false } = {}) {
  container.innerHTML = '<div class="video"><div class="empty">The avatar is getting ready to sign this…</div></div>';
  try {
    const url = await signedVideoUrl(genId);
    container.innerHTML = '';
    const box = document.createElement('div'); box.className = 'video';
    const v = document.createElement('video');
    v.src = url; v.controls = true; v.playsInline = true; v.muted = true; v.playbackRate = S.speed;
    v.setAttribute('aria-label', 'Avatar signing this message');
    box.appendChild(v); container.appendChild(box);
    if (autoplay) v.play().catch(() => {});
    return v;
  } catch (e) {
    container.innerHTML = `<p class="note">Video not available: ${esc(e.message)}</p>`;
    return null;
  }
}

function serviceName(raw) {
  if (!raw) return 'Alert';
  const g = roomInfo?.glossary?.[raw];
  return g ? `${g} (${raw})` : raw;
}

function renderPage(e, history = false) {
  $('#noPages').hidden = true;
  const cls = sevClass(e);
  const card = document.createElement('article');
  card.className = `page ${cls}`; card.id = `page-${e.seq}`;
  const sevText = cls === 'resolved' ? 'Resolved' : cls === 'urgent' ? 'Urgent' : 'Warning';
  card.innerHTML = `
    <div class="head"><span class="sev">${sevText}</span><strong>${esc(serviceName(e.meta?.service))}</strong><span class="when">${clock(e.ts)}</span></div>
    <div class="vid"></div>
    <p class="plain">${esc(e.plain)}</p>
    <details><summary>Original alert</summary>${esc(e.text)}</details>
    <div class="row">
      <span class="speed" role="group" aria-label="Signing speed">${[0.75, 1, 1.25].map((s) => `<button data-speed="${s}" aria-pressed="${s === S.speed}">${s}×</button>`).join('')}</span>
      <button class="btn small ghost" data-act="replay">Replay</button>
      ${cls === 'resolved' ? '' : '<button class="btn small urgent" data-act="ack">Acknowledge</button>'}
    </div>`;
  $('#pages').prepend(card);
  const vidBox = card.querySelector('.vid');
  let video = null;
  const fresh = !history;
  if (e.meta?.gen && S.pageFmt === 'english') {
    const b = document.createElement('button'); b.className = 'btn small ghost'; b.textContent = 'Watch in ASL';
    b.onclick = () => attachVideo(vidBox, e.meta.gen, { autoplay: true }).then((v) => { video = v; });
    vidBox.appendChild(b);
  } else if (e.meta?.gen) attachVideo(vidBox, e.meta.gen, { autoplay: fresh }).then((v) => { video = v; });
  else vidBox.innerHTML = `<p class="note">${e.meta?.genError ? `Avatar unavailable: ${esc(e.meta.genError)}` : 'No video.'}</p>`;
  card.querySelectorAll('[data-speed]').forEach((b) => b.onclick = () => {
    S.speed = parseFloat(b.dataset.speed);
    document.querySelectorAll('[data-speed]').forEach((x) => x.setAttribute('aria-pressed', String(parseFloat(x.dataset.speed) === S.speed)));
    document.querySelectorAll('video:not(#meVideo):not(#avatarVideo)').forEach((v) => { v.playbackRate = S.speed; });
  });
  card.querySelector('[data-act=replay]').onclick = () => { if (video) { video.currentTime = 0; video.playbackRate = S.speed; video.play(); } };
  const ackBtn = card.querySelector('[data-act=ack]');
  if (ackBtn) ackBtn.onclick = () => acknowledge(e);
  $('#pageCount').textContent = `${document.querySelectorAll('.page').length}`;
  if (fresh && cls !== 'resolved') raiseAlarm(e);
  if (cls === 'resolved') clearAlarm();
}

function raiseAlarm(e) {
  lastAlert = e;
  $('#alarmText').textContent = `New page: ${e.plain.split('. ')[0].replace(/\.$/, '')}`;
  const a = $('#alarm'); a.classList.remove('pulse'); void a.offsetWidth; a.classList.add('on', 'pulse');
  document.title = `■ PAGE · ${roomInfo?.title || 'Sign On-Call'}`;
  if (navigator.vibrate) navigator.vibrate([400, 150, 400, 150, 400]);
  if ('Notification' in window && Notification.permission === 'granted') new Notification('Sign On-Call page', { body: e.plain });
}
function clearAlarm() { $('#alarm').classList.remove('on', 'pulse'); document.title = `${roomInfo?.title || 'Room'} · Sign On-Call`; }

async function acknowledge(e) {
  if (!e || acked.has(e.seq)) return clearAlarm();
  acked.add(e.seq);
  clearAlarm();
  try { await api(`/api/rooms/${room}/events`, { json: { kind: 'ack', role: 'deaf', author: S.name, source: 'typed', text: `${S.name} acknowledged the page` } }); }
  catch (err) { toast(err.message); }
}
$('#alarmAck').onclick = () => acknowledge(lastAlert);

function renderTimeline(e, history = false) {
  const li = document.createElement('li');
  li.id = `ev-${e.seq}`;
  const [label, cls] = e.kind === 'handoff' ? ['Handoff', 'alert'] : e.kind === 'ack' ? ['Ack', 'typed'] : (SOURCE_LABEL[e.source] || ['', 'typed']);
  const who = e.kind === 'alert' ? 'Monitoring' : e.author;
  let extra = '';
  if (e.role === 'deaf' && (e.source === 'asl-live' || e.source === 'asl-video')) extra = e.meta?.edited ? ' · fixed before posting' : ' · checked before posting';
  li.innerHTML = `
    <div class="meta"><span class="who">${esc(who)}</span><span class="src ${cls}">${label || e.kind}</span><span>${clock(e.ts)}${extra}</span></div>
    <div>${esc(e.kind === 'alert' ? e.plain : e.text)}</div>`;
  if (e.role === 'hearing') {
    const actions = document.createElement('div'); actions.className = 'actions';
    actions.innerHTML = '<button class="btn small ghost">Watch in ASL</button>';
    const holder = document.createElement('div'); holder.className = 't-video';
    actions.querySelector('button').onclick = async () => {
      actions.remove();
      const { id } = await api('/api/sign', { json: { text: e.text, avatar: S.avatar, color: BG, room } });
      attachVideo(holder, id, { autoplay: true });
    };
    li.append(actions, holder);
  }
  if (e.kind === 'handoff' && e.meta?.gen) {
    const holder = document.createElement('div'); holder.className = 't-video'; li.appendChild(holder);
    attachVideo(holder, e.meta.gen, { autoplay: !history });
  }
  $('#timeline').prepend(li);
}

followRoom(room, (e, history) => {
  if (e.kind === 'alert') renderPage(e, history);
  if (e.kind === 'ack') { acked.add(lastAlert?.seq); document.querySelectorAll('.page [data-act=ack]').forEach((b) => { b.replaceWith(Object.assign(document.createElement('span'), { className: 'acked', textContent: `✓ ${e.author} has it` })); }); clearAlarm(); }
  renderTimeline(e, history);
  // Teammates' words: the live avatar signs them as they arrive.
  if (e.role === 'hearing' && e.kind === 'message' && !e.meta?.bridge && !history) {
    showCaption(`${e.author} (${e.source === 'voice' ? 'spoke' : 'typed'})`, e.text);
    if (live.state === 'live') live.sign(e.text); else signQueue.push(e.text);
    if (signQueue.length > 5) signQueue.shift();
  }
});

$('#handoffBtn').onclick = async () => {
  $('#handoffBtn').disabled = true;
  try { await api(`/api/rooms/${room}/handoff`, { json: { avatar: S.avatar, color: BG } }); }
  catch (e) { toast(e.message); }
  finally { $('#handoffBtn').disabled = false; }
};

document.addEventListener('keydown', (e) => {
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
  if (e.key === 'a' || e.key === 'A') { if ($('#alarm').classList.contains('on')) acknowledge(lastAlert); }
  if (e.key === ' ' && live.state === 'live' && (!S.handsFree || signingNow)) { e.preventDefault(); toggleManual(); }
});
if ('Notification' in window && Notification.permission === 'default') {
  document.addEventListener('click', () => Notification.requestPermission().catch(() => {}), { once: true });
}
window.addEventListener('pagehide', () => { live.stop(); });

// Live sessions hold one of the account's few slots. Hang up a bridge that is
// hidden or idle so the next person is not stuck in the waiting room.
let lastActivity = Date.now(); let hiddenSince = null;
const touch = () => { lastActivity = Date.now(); };
['keydown', 'pointerdown'].forEach((ev) => document.addEventListener(ev, touch));
const origOnEvent = live.onEvent;
live.onEvent = (e) => { if (/^(slr|asr|slg|sign_activity)/.test(e.type)) touch(); origOnEvent(e); };
document.addEventListener('visibilitychange', () => { hiddenSince = document.hidden ? Date.now() : null; });
setInterval(() => {
  if (!['live', 'waiting'].includes(live.state)) return;
  const idle = Date.now() - lastActivity > 10 * 60000;
  const hidden = hiddenSince && Date.now() - hiddenSince > 5 * 60000;
  if (idle || hidden) { live.stop(); stopCamera(); stopAudio(); toast('Left the bridge after a quiet spell. Join again any time.', 8000); }
}, 30000);
