// Thin client for the Sign-Speak REST API (https://docs.sign-speak.com).
// Runs on Cloudflare Workers and on Node 20+ (global fetch, FormData, Blob).

export const API = 'https://api.sign-speak.com/v1';

export class SignSpeakError extends Error {
  constructor(status, body) {
    super(body?.error?.message || `Sign-Speak HTTP ${status}`);
    this.status = status;
    this.code = body?.error?.code;
    this.body = body;
  }
}

export function client(key, { fetchImpl = fetch, base = API } = {}) {
  if (!key) throw new Error('SIGN_SPEAK_API_KEY is not set');
  const auth = { Authorization: `Bearer ${key}` };

  async function call(method, path, { json, body, headers = {}, raw = false } = {}) {
    const h = { ...auth, ...headers };
    if (json !== undefined) h['Content-Type'] = 'application/json';
    if (method === 'POST' && !h['Idempotency-Key'] && json !== undefined) h['Idempotency-Key'] = crypto.randomUUID();
    const res = await fetchImpl(base + path, { method, headers: h, body: json !== undefined ? JSON.stringify(json) : body });
    if (raw) {
      if (!res.ok) throw new SignSpeakError(res.status, await res.json().catch(() => null));
      return res;
    }
    const data = res.status === 204 ? null : await res.json().catch(() => null);
    if (!res.ok) throw new SignSpeakError(res.status, data);
    return data;
  }

  return {
    call,
    /** Text -> signing avatar video (background job). */
    generate: ({ text, avatar = 'v2-subject-2', background = 'solid', color = '#F3EFE6', model = 'slg.3.md' }) =>
      call('POST', '/sign/generations', {
        json: { model, input: { text }, avatar, ...(avatar.startsWith('v2-') ? { background, background_color: background === 'solid' ? color : undefined } : {}) },
      }),
    generation: (id) => call('GET', `/sign/generations/${encodeURIComponent(id)}`),
    /** Sign language video -> English (background job). */
    translate: ({ fileId, model = 'iris.5.gaze', hint, format = 'vtt' }) =>
      call('POST', '/sign/translations', {
        json: { model, input: { file_id: fileId }, response_format: format, ...(hint ? { hint } : {}) },
      }),
    translation: (id) => call('GET', `/sign/translations/${encodeURIComponent(id)}`),
    /** Speech audio -> English (background job). */
    transcribe: ({ fileId, hint }) =>
      call('POST', '/audio/transcriptions', { json: { model: 'asr.1', input: { file_id: fileId }, ...(hint ? { hint } : {}) } }),
    transcription: (id) => call('GET', `/audio/transcriptions/${encodeURIComponent(id)}`),
    /** Upload media. `purpose` must come before `file`. */
    upload: async (blob, filename = 'clip.webm') => {
      const fd = new FormData();
      fd.append('purpose', 'input');
      fd.append('file', blob, filename);
      return call('POST', '/files', { body: fd });
    },
    file: (id) => call('GET', `/files/${encodeURIComponent(id)}`),
    deleteFile: (id) => call('DELETE', `/files/${encodeURIComponent(id)}`),
    /** Text -> speech, MP3 (synchronous). */
    speech: ({ text, voice = 'default-female' }) =>
      call('POST', '/audio/speech', { json: { model: 'tts.1', input: text, voice }, raw: true }),
    /** Rate or correct one recognized segment. */
    feedback: ({ segmentId, rating, correction, comment }) =>
      call('POST', '/feedback', { json: { segment_id: segmentId, rating, ...(correction ? { correction } : {}), ...(comment ? { comment } : {}) } }),
    /** One short-lived client secret for a browser WebRTC session. */
    clientSecret: ({ session, beta, seconds = 120 }) =>
      call('POST', '/realtime/client_secrets', {
        json: { expires_after_seconds: seconds, session },
        headers: beta ? { 'Sign-Speak-Beta': beta } : {},
      }),
  };
}

const AVATARS = new Set(['v2-subject-1', 'v2-subject-2', 'v2-subject-3']);
const HEX = /^#[0-9a-fA-F]{6}$/;

/**
 * The real-time session for the Deaf engineer's console. Built on the server
 * so a browser can only pick from safe options.
 * - slr: continuous recognition with Sign Activity Detection autotrigger, so
 *   the engineer just signs; no buttons. Fast interim text from glimpse.
 * - asr: speech from the bridge audio they choose to share, as captions.
 * - slg: the avatar signs what hearing teammates say or type.
 */
export function consoleSession({ avatar, color, model, handsFree = true } = {}) {
  const slrModel = ['iris.5.glance', 'iris.5.view', 'iris.5.gaze'].includes(model) ? model : 'iris.5.glance';
  return {
    beta: handsFree ? 'slr-continuous, sign-activity-detection' : 'slr-continuous',
    session: {
      modalities: ['slr', 'asr', 'slg'],
      slr: {
        model: slrModel,
        interim: { model: 'iris.5.glimpse', rate_hz: 3 },
        continuous: true,
        eagerness: 'balanced',
        ...(handsFree ? { sign_activity_detection: { enabled: true, autotrigger: true } } : {}),
      },
      asr: { model: 'asr.1' },
      slg: {
        avatar: AVATARS.has(avatar) ? avatar : 'v2-subject-2',
        background: 'solid',
        background_color: HEX.test(color || '') ? color : '#F3EFE6',
        size: '480p',
      },
    },
  };
}
