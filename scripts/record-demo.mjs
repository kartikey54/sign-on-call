// Records the demo walk-through against the live app with real Sign-Speak
// calls, and writes scene marks so the voiceover and app audio can be lined up.
//   node scripts/record-demo.mjs <narration-durations.json> <outdir>
import { chromium } from 'playwright';
import fs from 'node:fs';

const [, , durFile, outDir] = process.argv;
const D = JSON.parse(fs.readFileSync(durFile, 'utf8'));
const BASE = process.env.BASE || 'https://sign-on-call.sharmakartikey54.workers.dev';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const post = (path, json) => fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(json) }).then((r) => r.json());

const ALERT_CHECKOUT = { receiver: 'sign-on-call', status: 'firing', alerts: [{ status: 'firing', labels: { alertname: 'CheckoutHighErrorRate', service: 'chk-svc', severity: 'critical' }, annotations: { summary: '5xx error rate is 23% on chk-svc for 5m', description: 'p99 latency 4.2s. Started after deploy 2026.12.17-0207.' } }] };
const ALERT_RESOLVED = { receiver: 'sign-on-call', status: 'resolved', alerts: [{ status: 'resolved', labels: { alertname: 'CheckoutHighErrorRate', service: 'chk-svc', severity: 'critical' }, annotations: { summary: 'Checkout errors back to normal' } }] };

// Warm the avatar cache so the pages in the recording sign at once.
const warm = await post('/api/rooms', { title: 'warm-up' });
for (const a of [ALERT_CHECKOUT, ALERT_RESOLVED]) {
  const { events } = await post(`/api/rooms/${warm.id}/alerts`, a);
  for (let i = 0; i < 60; i++) { const g = await (await fetch(`${BASE}/api/sign/${events[0].meta.gen}`)).json(); if (g.status === 'completed') break; await wait(2000); }
}
const room = await post('/api/rooms', { title: 'Checkout is down' });
console.log('room', room.id);

const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const ctx = await b.newContext({ viewport: { width: 1920, height: 1080 }, recordVideo: { dir: outDir, size: { width: 1920, height: 1080 } } });
await ctx.addInitScript(() => {
  try { localStorage.setItem('signoncall.settings', JSON.stringify({ name: 'Alex', text: 16, speed: 1, helpImprove: true, handsFree: true, model: 'iris.5.glance', avatar: 'v2-subject-2' })); localStorage.setItem('signoncall.team.name', 'Sam'); } catch {}
});
const p = await ctx.newPage();
const t0 = Date.now();
const now = () => (Date.now() - t0) / 1000;
const scenes = [];
let cur = null;
const start = (name) => { cur = { name, start: now() }; return cur; };
const end = () => { cur.end = now(); scenes.push(cur); console.log(cur.name, cur.start.toFixed(1), cur.end.toFixed(1)); };
const until = async (sec) => { const ms = (cur.start + sec - now()) * 1000; if (ms > 0) await wait(ms); };

await p.goto(`${BASE}/split.html?room=${room.id}`, { waitUntil: 'networkidle' });
await wait(2500);
const C = p.frameLocator('#c');
const T = p.frameLocator('#t');
const frame = async (re) => { for (let i = 0; i < 50; i++) { const f = p.frames().find((x) => re.test(x.url())); if (f) return f; await wait(200); } throw new Error('frame not found ' + re); };
const cf = await frame(/\/console(\.html)?\?/);
const tf = await frame(/\/team(\.html)?\?/);
console.log('frames', cf.url(), tf.url());
await T.locator('#voiceBtn').click();
await wait(800);

// S2: a page arrives
start('page');
await C.locator('#sendAlert').click();
await C.locator('.page video').waitFor({ timeout: 60000 });
await until(Math.max(D.n2 + 1.2, 12));
end();

// S3: acknowledge, join, sign a reply (sample clip as camera)
start('join');
await C.locator('#alarmAck').click();
await wait(1000);
await C.locator('#camSel').selectOption('/samples/reply-1.mp4');
await C.locator('#joinBtn').click();
await cf.waitForFunction(() => /live/.test(document.querySelector('#livePill').textContent), null, { timeout: 120000 });
await C.locator('.review textarea').waitFor({ timeout: 60000 });
await until(D.n3 + 0.8);
await wait(1200);
end();

// S4: fix the text, post it (feedback goes back to Sign-Speak)
start('fix');
const ta = C.locator('.review textarea').first();
const recognised = await ta.inputValue();
console.log('recognised:', recognised);
await wait(2500);
await ta.click();
await ta.press('ControlOrMeta+a');
await ta.pressSequentially('I am looking at it now. I will roll back the release in five minutes.', { delay: 28 });
await until(Math.max(D.n4 - 0.5, 5));
await ta.press('Enter');
const postedAt = now();
await wait(1000);
end();

// S5: teammate hears it (TTS), then narration
start('hear');
await tf.waitForFunction(() => (window.__marks || []).some((m) => m.k === 'tts'), null, { timeout: 30000 });
const ttsMark = (await tf.evaluate(() => window.__marks.find((m) => m.k === 'tts'))).t;
await wait(6500);
await until((ttsMark - t0) / 1000 - cur.start + 5 + D.n5 + 0.8);
end();

// S6: bridge audio becomes captions and live signing
start('bridge');
await until(D.n6 + 0.4);
await C.locator('#audioSel').selectOption('/samples/teammate-voice.mp3');
await wait(13000);
end();

// S7: teammate types, avatar signs it
start('typed');
await T.locator('#msg').pressSequentially('Rolling back now. Can you watch the error rate?', { delay: 22 });
await T.locator('#send').click();
await wait(9000);
await until(D.n7 + 6);
end();

// S8: a real human signer, live
start('human');
await C.locator('#camSel').selectOption('/samples/human-usda.mp4');
await wait(Math.max(D.n8 * 1000 - 1500, 8000));
await C.locator('#manualBtn').click().catch(() => {});
await C.locator('.review').first().waitFor({ timeout: 30000 }).catch(() => {});
await wait(1500);
await C.locator('.review [data-act=drop]').first().click().catch(() => {});
await wait(800);
end();

// S9: resolved, then shift handoff in ASL
start('resolve');
await post(`/api/rooms/${room.id}/alerts`, ALERT_RESOLVED);
await wait(4500);
await C.locator('#handoffBtn').click();
await until(D.n9 + 0.6);
end();
await cf.waitForFunction(() => [...document.querySelectorAll('#timeline li')].some((li) => /Shift handoff/.test(li.textContent) && li.querySelector('video') && !li.querySelector('video').paused), null, { timeout: 120000 });
start('handoff');
await wait(9000);
end();

const marks = {
  console: await cf.evaluate(() => (window.__marks || []).map((m) => ({ k: m.k, t: m.t }))),
  team: await tf.evaluate(() => (window.__marks || []).map((m) => ({ k: m.k, t: m.t, text: m.text }))),
};
await C.locator('#joinBtn').click().catch(() => {});
await wait(500);
const video = await p.video().path();
await ctx.close();
await b.close();
fs.writeFileSync(`${outDir}/marks.json`, JSON.stringify({ t0, room: room.id, scenes, marks, recognised, video, postedAt }, null, 2));
console.log('done', video);
