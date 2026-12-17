// Sign On-Call API. Same code runs as a Cloudflare Worker (D1 + static assets)
// and under Node (server/node.mjs, memory store). The Sign-Speak secret key
// stays here; browsers only ever get one-session client secrets.

import { client, consoleSession, SignSpeakError } from './signspeak.js';
import { normaliseAlerts, pageText, englishText, plainText } from './plain.js';
import { handoffText } from './handoff.js';
import { D1Store } from './store.js';

const KINDS = new Set(['message', 'ack', 'status']);
const SOURCES = new Set(['asl-live', 'asl-video', 'voice', 'typed']);
const ROLES = new Set(['deaf', 'hearing']);
const MAX_TEXT = 2000;
const MAX_UPLOAD = 60 * 1024 * 1024;

export const DEMO_GLOSSARY = {
  'chk-svc': 'checkout',
  'pay-db-01': 'payments database',
  'edge-gw': 'front door gateway',
};

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });
const bad = (msg, status = 400) => json({ error: msg }, status);

function roomId() {
  const a = 'abcdefghjkmnpqrstuvwxyz23456789';
  const b = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(b, (x) => a[x % a.length]).join('');
}

async function sha(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d), (x) => x.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

async function body(req) {
  try { return await req.json(); } catch { return null; }
}

function clean(s, max = MAX_TEXT) {
  return typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '';
}

/** Start (or reuse) an avatar video for this text. Returns the generation id. */
async function signVideo(ss, store, text, opts = {}) {
  const avatar = ['v2-subject-1', 'v2-subject-2', 'v2-subject-3'].includes(opts.avatar) ? opts.avatar : 'v2-subject-2';
  const color = /^#[0-9a-fA-F]{6}$/.test(opts.color || '') ? opts.color : '#F3EFE6';
  const key = 'gen:' + await sha(`${avatar}|${color}|${text}`);
  const hit = await store.cacheGet(key);
  if (hit) return hit;
  const g = await ss.generate({ text, avatar, color });
  await store.cacheSet(key, g.id);
  return g.id;
}

// Static assets ignore Range, and Safari will not play video without 206 responses.
export async function rangedAsset(req, env) {
  const res = await env.ASSETS.fetch(new Request(req.url, { method: 'GET' }));
  const range = req.headers.get('range');
  const m = range && /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!res.ok || !m) {
    const h = new Headers(res.headers); h.set('accept-ranges', 'bytes');
    return new Response(req.method === 'HEAD' ? null : res.body, { status: res.status, headers: h });
  }
  const buf = await res.arrayBuffer();
  const size = buf.byteLength;
  let start = m[1] === '' ? size - Number(m[2]) : Number(m[1]);
  let end = m[1] === '' || m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (start < 0) start = 0;
  if (start >= size || start > end) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
  const h = new Headers(res.headers);
  h.set('accept-ranges', 'bytes');
  h.set('content-range', `bytes ${start}-${end}/${size}`);
  h.set('content-length', String(end - start + 1));
  return new Response(req.method === 'HEAD' ? null : buf.slice(start, end + 1), { status: 206, headers: h });
}

export function makeApp({ store: fixedStore, key, fetchImpl, limits = true } = {}) {
  let ready = null;
  return async function handle(req, env = {}) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (!p.startsWith('/api/')) {
      if (!env.ASSETS) return new Response('Not found', { status: 404 });
      if (/^\/(media|samples)\//.test(p)) return rangedAsset(req, env);
      return env.ASSETS.fetch(req);
    }

    const store = fixedStore || new D1Store(env.DB);
    if (!fixedStore && !ready) ready = store.init();
    if (ready) await ready;
    const ss = client(key || env.SIGN_SPEAK_API_KEY, fetchImpl ? { fetchImpl } : {});
    const ip = req.headers.get('CF-Connecting-IP') || req.headers.get('X-Forwarded-For') || 'local';
    const limit = async (name, n, windowSec = 3600) =>
      !limits || await store.hit(`${name}:${ip}`, windowSec, n);
    // A daily ceiling across everyone, so the demo keeps working for judges
    // even if one visitor (or a script) goes wild.
    const daily = async (name, n) => !limits || await store.hit(`day:${name}`, 86400, n);

    // Same-origin writes only: stops other sites from spending our credits.
    if (req.method !== 'GET') {
      const origin = req.headers.get('Origin');
      if (origin && origin !== url.origin) return bad('cross-origin request refused', 403);
    }

    try {
      let m;
      if (p === '/api/health') return json({ ok: true });

      if (p === '/api/rooms' && req.method === 'POST') {
        if (!await limit('rooms', 30)) return bad('too many rooms, try later', 429);
        const b = (await body(req)) || {};
        const room = { id: roomId(), title: clean(b.title, 80) || 'Checkout is down', glossary: { ...DEMO_GLOSSARY }, created: Date.now() };
        await store.createRoom(room);
        return json(room, 201);
      }

      if ((m = p.match(/^\/api\/rooms\/([a-z0-9]{8})(\/.*)?$/))) {
        const room = await store.getRoom(m[1]);
        if (!room) return bad('no such room', 404);
        const sub = m[2] || '';

        if (!sub && req.method === 'GET') return json(room);
        if (!sub && req.method === 'PATCH') {
          const b = (await body(req)) || {};
          if (b.glossary && typeof b.glossary === 'object') {
            const g = {};
            for (const [k, v] of Object.entries(b.glossary).slice(0, 50)) {
              const kk = clean(k, 60); const vv = clean(v, 80);
              if (kk && vv) g[kk] = vv;
            }
            room.glossary = g;
            await store.setGlossary(room.id, g);
          }
          return json(room);
        }

        if (sub === '/events' && req.method === 'GET') {
          const after = Math.max(0, parseInt(url.searchParams.get('after') || '0', 10) || 0);
          return json({ events: await store.listEvents(room.id, after) });
        }

        if (sub === '/events' && req.method === 'POST') {
          if (!await limit('events', 600)) return bad('slow down', 429);
          const b = (await body(req)) || {};
          if (!KINDS.has(b.kind)) return bad('kind must be message, ack or status');
          const text = clean(b.text);
          if (b.kind === 'message' && !text) return bad('text is required');
          const meta = {};
          if (typeof b.meta?.confidence === 'number') meta.confidence = Math.max(0, Math.min(1, b.meta.confidence));
          if (typeof b.meta?.edited === 'boolean') meta.edited = b.meta.edited;
          if (b.meta?.bridge === true) meta.bridge = true;
          if (typeof b.meta?.original === 'string') meta.original = clean(b.meta.original);
          if (typeof b.meta?.captions === 'string') meta.captions = clean(b.meta.captions, 8000);
          const ev = await store.addEvent(room.id, {
            kind: b.kind, author: clean(b.author, 40) || (b.role === 'deaf' ? 'On-call' : 'Teammate'),
            role: ROLES.has(b.role) ? b.role : 'hearing', text, source: SOURCES.has(b.source) ? b.source : 'typed', meta,
          });
          return json(ev, 201);
        }

        if (sub === '/alerts' && req.method === 'POST') {
          if (!await limit('alerts', 30) || !await daily('alerts', 300)) return bad('too many alerts, try later', 429);
          const alerts = normaliseAlerts(await body(req)).slice(0, 5);
          if (!alerts.length) return bad('no alerts in body');
          const out = [];
          for (const a of alerts) {
            const plain = pageText(a, room.glossary);
            const ev = await store.addEvent(room.id, {
              kind: 'alert', author: 'Monitoring', role: 'system', text: clean(englishText(a)), plain, source: 'alert',
              meta: { severity: a.severity, service: a.service, status: a.status },
            });
            try {
              const gen = await signVideo(ss, store, plain, {});
              ev.meta = (await store.patchMeta(room.id, ev.seq, { gen })) || { ...ev.meta, gen };
            } catch (e) {
              ev.meta = (await store.patchMeta(room.id, ev.seq, { genError: e.message })) || ev.meta;
            }
            out.push(ev);
          }
          return json({ events: out }, 201);
        }

        if (sub === '/handoff' && req.method === 'POST') {
          if (!await limit('handoff', 20) || !await daily('handoff', 150)) return bad('too many handoffs, try later', 429);
          const b = (await body(req)) || {};
          const events = await store.listEvents(room.id, 0, 2000);
          const text = handoffText(room, events.filter((e) => e.kind !== 'handoff'));
          const ev = await store.addEvent(room.id, { kind: 'handoff', author: 'Sign On-Call', role: 'system', text, plain: text, source: 'typed', meta: {} });
          const gen = await signVideo(ss, store, text, { avatar: b.avatar, color: b.color });
          ev.meta = (await store.patchMeta(room.id, ev.seq, { gen })) || { gen };
          return json(ev, 201);
        }
        return bad('not found', 404);
      }

      if (p === '/api/sign' && req.method === 'POST') {
        if (!await limit('sign', 60) || !await daily('sign', 400)) return bad('too many videos, try later', 429);
        const b = (await body(req)) || {};
        const text = clean(b.text, 1000);
        if (!text) return bad('text is required');
        // Team messages are signed as written, but team names and jargon
        // become plain words first when the room has a glossary.
        let glossary = {};
        if (/^[a-z0-9]{8}$/.test(b.room || '')) glossary = (await store.getRoom(b.room))?.glossary || {};
        const signed = b.plain === false ? text : plainText(text, glossary);
        return json({ id: await signVideo(ss, store, signed, b), text: signed });
      }

      if ((m = p.match(/^\/api\/sign\/(slggen_[a-z0-9]+)$/)) && req.method === 'GET') {
        const g = await ss.generation(m[1]);
        return json({ status: g.status, url: g.output?.url || null, duration: g.output?.duration_sec || null, error: g.error?.message || null });
      }

      if (p === '/api/files' && req.method === 'POST') {
        if (!await limit('files', 20) || !await daily('files', 200)) return bad('too many uploads, try later', 429);
        const len = parseInt(req.headers.get('Content-Length') || '0', 10);
        if (len > MAX_UPLOAD) return bad('clip too large (60 MB max)', 413);
        const blob = await req.blob();
        if (!blob.size) return bad('empty upload');
        if (blob.size > MAX_UPLOAD) return bad('clip too large (60 MB max)', 413);
        const type = (req.headers.get('Content-Type') || 'video/webm').split(';')[0];
        if (!/^(video|audio)\//.test(type)) return bad('send a video or audio clip', 415);
        const ext = type.includes('mp4') ? 'mp4' : type.includes('ogg') ? 'ogg' : type.includes('wav') ? 'wav' : type.includes('mpeg') ? 'mp3' : 'webm';
        const f = await ss.upload(new Blob([blob], { type }), `clip.${ext}`);
        return json({ id: f.id, status: f.status }, 201);
      }

      if ((m = p.match(/^\/api\/files\/(file_[a-z0-9]+)$/)) && req.method === 'DELETE') {
        await ss.deleteFile(m[1]).catch(() => {});
        return json({ ok: true });
      }

      if ((m = p.match(/^\/api\/files\/(file_[a-z0-9]+)$/)) && req.method === 'GET') {
        const f = await ss.file(m[1]);
        return json({ id: f.id, status: f.status, error: f.error?.message || null, duration: f.duration_sec ?? null });
      }

      if (p === '/api/translate' && req.method === 'POST') {
        if (!await limit('translate', 30) || !await daily('translate', 150)) return bad('too many translations, try later', 429);
        const b = (await body(req)) || {};
        if (!/^file_[a-z0-9]+$/.test(b.file_id || '')) return bad('file_id is required');
        let hint = clean(b.hint, 400);
        if (/^[a-z0-9]{8}$/.test(b.room || '')) {
          const room = await store.getRoom(b.room);
          if (room) hint = [hint, 'On-call incident.', Object.values(room.glossary).join(', ')].filter(Boolean).join(' ');
        }
        const model = ['iris.5.glance', 'iris.5.view', 'iris.5.gaze'].includes(b.model) ? b.model : 'iris.5.gaze';
        const t = await ss.translate({ fileId: b.file_id, model, hint: hint || undefined });
        return json({ id: t.id, status: t.status, model }, 202);
      }

      if ((m = p.match(/^\/api\/translate\/(slrtx_[a-z0-9]+)$/)) && req.method === 'GET') {
        const t = await ss.translation(m[1]);
        let captions = null;
        if (t.status === 'completed' && t.caption_file?.url) {
          const r = await fetch(t.caption_file.url);
          if (r.ok) captions = await r.text();
        }
        return json({ status: t.status, text: t.text || '', segments: t.segments || [], captions, error: t.error?.message || null });
      }

      if (p === '/api/transcribe' && req.method === 'POST') {
        if (!await limit('transcribe', 60) || !await daily('transcribe', 400)) return bad('too many transcriptions, try later', 429);
        const b = (await body(req)) || {};
        if (!/^file_[a-z0-9]+$/.test(b.file_id || '')) return bad('file_id is required');
        let hint;
        if (/^[a-z0-9]{8}$/.test(b.room || '')) {
          const room = await store.getRoom(b.room);
          if (room) hint = ['On-call incident.', ...Object.keys(room.glossary)].join(' ');
        }
        const t = await ss.transcribe({ fileId: b.file_id, hint });
        return json({ id: t.id, status: t.status }, 202);
      }

      if ((m = p.match(/^\/api\/transcribe\/([a-z]+_[a-z0-9]+)$/)) && req.method === 'GET') {
        const t = await ss.transcription(m[1]);
        return json({ status: t.status, text: t.text || '', error: t.error?.message || null });
      }

      if (p === '/api/speech' && req.method === 'POST') {
        if (!await limit('speech', 200) || !await daily('speech', 1500)) return bad('too much speech, try later', 429);
        const b = (await body(req)) || {};
        const text = clean(b.text, 1000);
        if (!text) return bad('text is required');
        const r = await ss.speech({ text, voice: b.voice === 'default-male' ? 'default-male' : 'default-female' });
        return new Response(r.body, { headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' } });
      }

      if (p === '/api/feedback' && req.method === 'POST') {
        if (!await limit('feedback', 200)) return bad('slow down', 429);
        const b = (await body(req)) || {};
        if (!/^seg_[a-z0-9]+$/.test(b.segment_id || '')) return bad('segment_id is required');
        if (!['good', 'bad'].includes(b.rating)) return bad('rating must be good or bad');
        await ss.feedback({ segmentId: b.segment_id, rating: b.rating, correction: clean(b.correction, 500) || undefined, comment: clean(b.comment, 300) || undefined });
        return json({ ok: true });
      }

      if (p === '/api/realtime' && req.method === 'POST') {
        if (!await limit('realtime', 20) || !await daily('realtime', 200)) return bad('too many live sessions this hour, try later', 429);
        const b = (await body(req)) || {};
        const { session, beta } = consoleSession({ avatar: b.avatar, color: b.color, model: b.model, handsFree: b.handsFree !== false });
        const s = await ss.clientSecret({ session, beta });
        return json({ client_secret: s.client_secret.value, expires_at: s.client_secret.expires_at, ice_servers: s.ice_servers || [], session: s.session });
      }

      return bad('not found', 404);
    } catch (e) {
      if (e instanceof SignSpeakError) {
        const status = e.status === 402 || e.status === 429 ? e.status : 502;
        return json({ error: e.message, code: e.code || null }, status);
      }
      return json({ error: 'server error', detail: String(e.message || e).slice(0, 200) }, 500);
    }
  };
}

let app = null;
export default {
  async fetch(req, env) {
    if (!app) app = makeApp({});
    return app(req, env);
  },
};
