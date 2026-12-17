import test from 'node:test';
import assert from 'node:assert/strict';
import { makeApp } from '../src/worker.js';
import { MemoryStore } from '../src/store.js';
import { consoleSession } from '../src/signspeak.js';

// A fake Sign-Speak API that records every call.
function fakeApi() {
  const calls = [];
  let n = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const body = init.body && typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    calls.push({ method: init.method, path: u.pathname, body, headers: init.headers });
    const j = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'Content-Type': 'application/json' } });
    if (u.pathname === '/v1/sign/generations' && init.method === 'POST') return j({ id: `slggen_${++n}abc`, status: 'queued' }, 202);
    if (u.pathname.startsWith('/v1/sign/generations/')) return j({ status: 'completed', output: { url: 'https://cdn.example/v.mp4', duration_sec: 3 } });
    if (u.pathname === '/v1/realtime/client_secrets') return j({ client_secret: { value: 's8k_cs_test', expires_at: 1 }, ice_servers: [], session: body.session });
    if (u.pathname === '/v1/sign/translations' && init.method === 'POST') return j({ id: 'slrtx_1abc', status: 'queued' }, 202);
    if (u.pathname === '/v1/files' && init.method === 'POST') return j({ id: 'file_1abc', status: 'processing' }, 201);
    if (u.pathname === '/v1/audio/speech') return new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'audio/mpeg' } });
    if (u.pathname === '/v1/feedback') return j({ ok: true }, 201);
    if (u.pathname === '/v1/audio/transcriptions') return j({ id: 'asrtx_1abc', status: 'queued' }, 202);
    return j({ error: { message: 'nope' } }, 404);
  };
  return { calls, fetchImpl };
}

const base = 'http://app.test';
function req(app, path, { method = 'GET', json, headers = {} } = {}) {
  return app(new Request(base + path, { method, headers: { ...(json ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: json ? JSON.stringify(json) : undefined }), {});
}

async function setup(opts = {}) {
  const api = fakeApi();
  const app = makeApp({ store: new MemoryStore(), key: 's8k_sk_test', fetchImpl: api.fetchImpl, ...opts });
  const room = await (await req(app, '/api/rooms', { method: 'POST', json: { title: 'Test' } })).json();
  return { app, api, room };
}

test('alert webhook stores plain text and starts one avatar video, cached', async () => {
  const { app, api, room } = await setup();
  const alert = { title: 'X', service: 'chk-svc', severity: 'critical', summary: '5xx at 23%' };
  const r = await req(app, `/api/rooms/${room.id}/alerts`, { method: 'POST', json: alert });
  assert.equal(r.status, 201);
  const { events } = await r.json();
  assert.match(events[0].plain, /^Urgent page for the checkout service/);
  assert.ok(events[0].meta.gen.startsWith('slggen_'));
  const gen = api.calls.filter((c) => c.path === '/v1/sign/generations');
  assert.equal(gen.length, 1);
  assert.equal(gen[0].body.input.text, events[0].plain);
  assert.equal(gen[0].body.model, 'slg.3.md');
  await req(app, `/api/rooms/${room.id}/alerts`, { method: 'POST', json: alert });
  assert.equal(api.calls.filter((c) => c.path === '/v1/sign/generations').length, 1, 'same text reuses the video');
});

test('events: validation, roles and polling', async () => {
  const { app, room } = await setup();
  assert.equal((await req(app, `/api/rooms/${room.id}/events`, { method: 'POST', json: { kind: 'hack' } })).status, 400);
  assert.equal((await req(app, `/api/rooms/${room.id}/events`, { method: 'POST', json: { kind: 'message', text: '  ' } })).status, 400);
  const ok = await req(app, `/api/rooms/${room.id}/events`, { method: 'POST', json: { kind: 'message', role: 'deaf', author: 'Alex', source: 'asl-live', text: 'On it.', meta: { confidence: 3, edited: true, evil: 'x' } } });
  assert.equal(ok.status, 201);
  const e = await ok.json();
  assert.equal(e.meta.confidence, 1);
  assert.equal(e.meta.evil, undefined);
  const { events } = await (await req(app, `/api/rooms/${room.id}/events?after=0`)).json();
  assert.equal(events.length, 1);
  const { events: none } = await (await req(app, `/api/rooms/${room.id}/events?after=1`)).json();
  assert.equal(none.length, 0);
  assert.equal((await req(app, '/api/rooms/zzzzzzzz/events')).status, 404);
});

test('cross-origin writes are refused', async () => {
  const { app, room } = await setup();
  const r = await req(app, `/api/rooms/${room.id}/events`, { method: 'POST', json: { kind: 'message', text: 'x' }, headers: { Origin: 'https://evil.example' } });
  assert.equal(r.status, 403);
});

test('realtime secret: server-built session, beta header, no browser-chosen models', async () => {
  const { app, api } = await setup();
  const r = await req(app, '/api/realtime', { method: 'POST', json: { avatar: 'v2-subject-1', model: 'slr.4.md', color: 'red' } });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.client_secret, 's8k_cs_test');
  const call = api.calls.find((c) => c.path === '/v1/realtime/client_secrets');
  assert.equal(call.headers['Sign-Speak-Beta'], 'slr-continuous, sign-activity-detection');
  assert.deepEqual(call.body.session.modalities, ['slr', 'asr', 'slg']);
  assert.equal(call.body.session.slr.model, 'iris.5.glance');
  assert.equal(call.body.session.slr.interim.model, 'iris.5.glimpse');
  assert.equal(call.body.session.slr.continuous, true);
  assert.equal(call.body.session.slr.sign_activity_detection.autotrigger, true);
  assert.equal(call.body.session.slg.avatar, 'v2-subject-1');
  assert.equal(call.body.session.slg.background_color, '#F3EFE6');
});

test('manual mode drops sign activity detection', () => {
  const { session, beta } = consoleSession({ handsFree: false, model: 'iris.5.gaze' });
  assert.equal(beta, 'slr-continuous');
  assert.equal(session.slr.sign_activity_detection, undefined);
  assert.equal(session.slr.model, 'iris.5.gaze');
});

test('translation gets the room glossary as a hint', async () => {
  const { app, api, room } = await setup();
  const r = await req(app, '/api/translate', { method: 'POST', json: { file_id: 'file_1abc', room: room.id } });
  assert.equal(r.status, 202);
  const call = api.calls.find((c) => c.path === '/v1/sign/translations');
  assert.equal(call.body.model, 'iris.5.gaze');
  assert.match(call.body.hint, /checkout/);
  assert.equal(call.body.response_format, 'vtt');
  assert.equal((await req(app, '/api/translate', { method: 'POST', json: { file_id: '../x' } })).status, 400);
});

test('upload sends purpose before file and rejects non-media', async () => {
  const { app, api } = await setup();
  const r = await app(new Request(base + '/api/files', { method: 'POST', headers: { 'Content-Type': 'video/webm' }, body: new Uint8Array([1, 2, 3]) }), {});
  assert.equal(r.status, 201);
  const call = api.calls.find((c) => c.path === '/v1/files');
  assert.deepEqual([...call.body.keys()], ['purpose', 'file']);
  const bad = await app(new Request(base + '/api/files', { method: 'POST', headers: { 'Content-Type': 'text/html' }, body: 'x' }), {});
  assert.equal(bad.status, 415);
});

test('speech streams mp3, feedback validates', async () => {
  const { app } = await setup();
  const s = await req(app, '/api/speech', { method: 'POST', json: { text: 'hello' } });
  assert.equal(s.headers.get('Content-Type'), 'audio/mpeg');
  assert.equal((await s.arrayBuffer()).byteLength, 3);
  assert.equal((await req(app, '/api/feedback', { method: 'POST', json: { segment_id: 'seg_abc', rating: 'meh' } })).status, 400);
  assert.equal((await req(app, '/api/feedback', { method: 'POST', json: { segment_id: 'seg_abc', rating: 'bad', correction: 'roll back' } })).status, 200);
});

test('team messages are signed in plain words', async () => {
  const { app, api, room } = await setup();
  const r = await req(app, '/api/sign', { method: 'POST', json: { text: 'Is chk-svc OOMKilled?', room: room.id } });
  const j = await r.json();
  assert.equal(j.text, 'Is checkout ran out of memory?');
  assert.equal(api.calls.at(-1).body.input.text, j.text);
});

test('handoff creates a signed summary', async () => {
  const { app, room } = await setup();
  await req(app, `/api/rooms/${room.id}/alerts`, { method: 'POST', json: { service: 'chk-svc', severity: 'critical', summary: 'errors' } });
  const r = await req(app, `/api/rooms/${room.id}/handoff`, { method: 'POST', json: {} });
  const e = await r.json();
  assert.equal(e.kind, 'handoff');
  assert.match(e.text, /Shift handoff for Test/);
  assert.ok(e.meta.gen);
});

test('rate limits answer 429', async () => {
  const { app } = await setup();
  let last;
  for (let i = 0; i < 21; i++) last = await req(app, '/api/realtime', { method: 'POST', json: {} });
  assert.equal(last.status, 429);
});

test('glossary can be edited', async () => {
  const { app, room } = await setup();
  const r = await req(app, `/api/rooms/${room.id}`, { method: 'PATCH', json: { glossary: { 'inv-svc': 'inventory', bad: '' } } });
  const j = await r.json();
  assert.deepEqual(j.glossary, { 'inv-svc': 'inventory' });
  const again = await (await req(app, `/api/rooms/${room.id}`)).json();
  assert.deepEqual(again.glossary, { 'inv-svc': 'inventory' });
});

test('cached avatar videos expire before Sign-Speak drops them', async () => {
  const s = new MemoryStore();
  await s.cacheSet('k', 'v');
  assert.equal(await s.cacheGet('k'), 'v');
  s.cache.get('k').ts -= 21 * 24 * 3600 * 1000;
  assert.equal(await s.cacheGet('k'), null);
});

test('daily ceiling applies across addresses', async () => {
  const { app } = await setup();
  let last;
  for (let i = 0; i < 201; i++) {
    last = await app(new Request(base + '/api/realtime', { method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': `10.0.${i >> 8}.${i & 255}` }, body: '{}' }), {});
  }
  assert.equal(last.status, 429);
});

test('uploaded clips can be deleted', async () => {
  const { app, api } = await setup();
  const r = await app(new Request(base + '/api/files/file_1abc', { method: 'DELETE' }), {});
  assert.equal(r.status, 200);
  assert.ok(api.calls.some((c) => c.method === 'DELETE' && c.path === '/v1/files/file_1abc'));
});
