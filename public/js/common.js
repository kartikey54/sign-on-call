// Shared helpers for the console and team pages.

export const $ = (s, el = document) => el.querySelector(s);
export const roomFromUrl = () => new URLSearchParams(location.search).get('room') || '';

export async function api(path, opts = {}) {
  const init = { method: opts.method || (opts.json !== undefined || opts.body !== undefined ? 'POST' : 'GET'), headers: {} };
  if (opts.json !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(opts.json); }
  if (opts.body !== undefined) { init.body = opts.body; if (opts.type) init.headers['Content-Type'] = opts.type; }
  const r = await fetch(path, init);
  if (opts.raw) { if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`); return r; }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll a Sign-Speak background job through our API until it finishes. */
export async function waitFor(path, { every = 1500, max = 180, done = (j) => ['completed', 'failed', 'canceled', 'ready', 'rejected'].includes(j.status) } = {}) {
  for (let i = 0; i < max; i++) {
    const j = await api(path);
    if (done(j)) return j;
    await sleep(every);
  }
  throw new Error('timed out waiting for Sign-Speak');
}

/** Avatar video URL for a generation id (URLs are short-lived, so fetch fresh). */
export async function signedVideoUrl(genId) {
  const j = await waitFor(`/api/sign/${genId}`);
  if (j.status !== 'completed') throw new Error(j.error || 'the avatar video failed');
  return j.url;
}

/** Upload a clip and wait until Sign-Speak has checked it. */
export async function uploadClip(blob) {
  const f = await api('/api/files', { body: blob, type: blob.type || 'video/webm' });
  const ready = await waitFor(`/api/files/${f.id}`, { every: 1000 });
  if (ready.status !== 'ready') throw new Error(ready.error || 'the clip was rejected');
  return f.id;
}

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function clock(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export const SOURCE_LABEL = {
  'asl-live': ['ASL live', 'asl'], 'asl-video': ['ASL clip', 'asl'], voice: ['Voice', 'voice'], typed: ['Typed', 'typed'], alert: ['Alert', 'alert'],
};

let toastTimer;
export function toast(msg, ms = 3500) {
  let t = $('.toast');
  if (!t) { t = document.createElement('div'); t.className = 'toast'; t.setAttribute('role', 'status'); document.body.appendChild(t); }
  t.textContent = msg; t.classList.add('on');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on'), ms);
}

const KEY = 'signoncall.settings';
export function settings(defaults = {}) {
  let s = {};
  try { s = JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { s = {}; }
  const obj = { ...defaults, ...s };
  return new Proxy(obj, {
    set(o, k, v) { o[k] = v; try { localStorage.setItem(KEY, JSON.stringify(o)); } catch {} return true; },
  });
}

/** Long-poll-ish event feed. Calls onEvent for each new timeline event. */
export function followRoom(room, onEvent, every = 1500) {
  let after = 0; let stopped = false; let first = true;
  (async function loop() {
    while (!stopped) {
      try {
        const { events } = await api(`/api/rooms/${room}/events?after=${after}`);
        for (const e of events) { after = Math.max(after, e.seq); onEvent(e, first); }
        first = false;
      } catch (e) { /* keep polling through blips */ }
      await sleep(document.hidden ? every * 3 : every);
    }
  })();
  return () => { stopped = true; };
}

/**
 * Make a stream from a sample clip, for people without a camera or who don't
 * sign. Video goes through a canvas so frames keep flowing after the clip
 * ends (recognition needs to see the signer stop).
 */
export async function sampleStream(src, { muted = true, autoplay = false } = {}) {
  const v = document.createElement('video');
  v.src = src; v.crossOrigin = 'anonymous'; v.playsInline = true; v.muted = muted;
  v.style.position = 'fixed'; v.style.left = '-9999px'; v.style.width = '640px';
  document.body.appendChild(v);
  await v.play();
  const tracks = [];
  let timer = null;
  if (v.videoWidth) {
    const c = document.createElement('canvas');
    c.width = v.videoWidth; c.height = v.videoHeight;
    const g = c.getContext('2d');
    const draw = () => { if (v.readyState >= 2) g.drawImage(v, 0, 0, c.width, c.height); };
    draw();
    timer = setInterval(draw, 40);
    tracks.push(...c.captureStream(25).getVideoTracks());
  }
  const media = v.captureStream ? v.captureStream() : v.mozCaptureStream();
  tracks.push(...media.getAudioTracks());
  const stream = new MediaStream(tracks);
  // Hold at the first frame until the session is admitted (see replaySamples).
  if (!autoplay) { v.pause(); v.currentTime = 0; }
  const el = v;
  const origRemove = el.remove.bind(el);
  el.remove = () => { clearInterval(timer); origRemove(); };
  return { stream, el };
}
