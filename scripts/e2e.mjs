// End-to-end check against the real Sign-Speak API, in headless Chromium.
// Needs the local server running (npm start). Usage: node scripts/e2e.mjs [outdir]
import { chromium } from 'playwright';
const out = process.argv[2] || '/tmp';
const BASE = process.env.BASE || 'http://127.0.0.1:8790';
const b = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const p = await ctx.newPage();
p.on('console', (m) => { if (m.type() === 'error') log('console error:', m.text()); });
p.on('pageerror', (e) => log('page error:', e.message));
await p.goto(BASE + '/');
await p.click('#startBtn');
await p.waitForSelector('#links.on');
const consoleUrl = await p.getAttribute('#consoleLink', 'href');
const room = new URL(BASE + consoleUrl).searchParams.get('room');
log('room', room);
await p.goto(BASE + consoleUrl);
await p.waitForFunction(() => document.querySelector('#roomTitle').textContent !== 'Loading room…');

// 1. page
await p.selectOption('#sampleAlert', 'checkout');
await p.click('#sendAlert');
await p.waitForSelector('.page video', { timeout: 120000 });
log('page plain:', await p.textContent('.page .plain'));
await p.screenshot({ path: `${out}/1-page.png` });

// 2. join bridge with sample reply clip and teammate voice
await p.selectOption('#camSel', '/samples/reply-1.mp4');
await p.selectOption('#audioSel', '/samples/teammate-voice.mp3');
await p.click('#joinBtn');
await p.waitForFunction(() => /live/.test(document.querySelector('#livePill').textContent), null, { timeout: 90000 });
log('live');
await p.waitForSelector('.review textarea', { timeout: 60000 }).catch(async (e) => { log(await p.evaluate(() => (window.__events || []).join('\n'))); await p.screenshot({ path: `${out}/fail.png` }); throw e; });
log('review:', await p.inputValue('.review textarea'));
await p.waitForFunction(() => /Bridge audio/.test(document.querySelector('#caption').textContent), null, { timeout: 30000 }).catch(() => log('no bridge caption'));
log('caption:', await p.textContent('#caption'));
await p.screenshot({ path: `${out}/2-live.png` });
await p.click('.review [data-act=post]');
await p.waitForFunction(() => [...document.querySelectorAll('#timeline li')].some((li) => /ASL live/.test(li.textContent)));
log('posted');

// 3. teammate view: hears it, types back
const t = await ctx.newPage();
await t.goto(`${BASE}/team.html?room=${room}`);
await t.waitForSelector('#timeline li');
await t.fill('#msg', 'Thanks Alex. Is pay-db-01 OK too?');
await t.click('#send');
await p.waitForFunction(() => /pay-db-01 OK/.test(document.querySelector('#caption').textContent), null, { timeout: 15000 });
log('console caption:', await p.textContent('#caption'));
await t.screenshot({ path: `${out}/3-team.png` });
await p.waitForTimeout(6000);
await p.screenshot({ path: `${out}/4-avatar-signing.png` });

// 4. clip translation (REST)
await p.click('#sampleClipBtn');
await p.waitForFunction(() => document.querySelectorAll('.review').length > 0 && /done/.test(document.querySelector('#clipStatus').textContent), null, { timeout: 180000 });
log('clip review:', await p.inputValue('.review textarea'));
await p.click('.review [data-act=drop]');

// 5. handoff
await p.click('#handoffBtn');
await p.waitForFunction(() => [...document.querySelectorAll('#timeline li')].some((li) => /Shift handoff/.test(li.textContent) && li.querySelector('video')), null, { timeout: 120000 });
log('handoff:', await p.evaluate(() => [...document.querySelectorAll('#timeline li')].find((li) => /Shift handoff/.test(li.textContent)).textContent.trim().slice(0, 300)));
await p.screenshot({ path: `${out}/5-handoff.png` });
await p.click('#joinBtn');
await b.close();
log('E2E OK');
