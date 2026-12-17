// Run Sign On-Call locally with no dependencies:
//   SIGN_SPEAK_API_KEY=s8k_sk_... node server/node.mjs
// Serves public/ and the same API the Cloudflare Worker serves, with an
// in-memory store (rooms vanish on restart).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { makeApp } from '../src/worker.js';
import { MemoryStore } from '../src/store.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const port = parseInt(process.env.PORT || '8790', 10);
const key = process.env.SIGN_SPEAK_API_KEY;
if (!key) { console.error('Set SIGN_SPEAK_API_KEY (a Sign-Speak secret key, s8k_sk_...)'); process.exit(1); }

const app = makeApp({ store: new MemoryStore(), key, limits: process.env.NO_LIMITS !== '1' });
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.json': 'application/json', '.ico': 'image/x-icon', '.txt': 'text/plain' };

function serveStatic(req, res) {
  let rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.resolve(root, '.' + rel);
  if (!file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
  const tryFiles = [file, file + '.html'];
  const f = tryFiles.find((x) => fs.existsSync(x) && fs.statSync(x).isFile());
  if (!f) { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found'); return; }
  const stat = fs.statSync(f);
  const type = TYPES[path.extname(f)] || 'application/octet-stream';
  const range = req.headers.range && /bytes=(\d*)-(\d*)/.exec(req.headers.range);
  if (range && /^(video|audio)/.test(type)) {
    const start = range[1] ? parseInt(range[1], 10) : 0;
    const end = range[2] ? parseInt(range[2], 10) : stat.size - 1;
    res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 });
    fs.createReadStream(f, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': stat.size, 'Accept-Ranges': 'bytes' });
  fs.createReadStream(f).pipe(res);
}

http.createServer(async (req, res) => {
  if (!req.url.startsWith('/api/')) return serveStatic(req, res);
  const url = `http://${req.headers.host || `127.0.0.1:${port}`}${req.url}`;
  const hasBody = !['GET', 'HEAD'].includes(req.method);
  const request = new Request(url, {
    method: req.method,
    headers: Object.fromEntries(Object.entries(req.headers).filter(([, v]) => typeof v === 'string')),
    body: hasBody ? Readable.toWeb(req) : undefined,
    duplex: hasBody ? 'half' : undefined,
  });
  try {
    const r = await app(request, {});
    res.writeHead(r.status, Object.fromEntries(r.headers));
    if (r.body) Readable.fromWeb(r.body).pipe(res); else res.end();
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: String(e.message || e) }));
  }
}).listen(port, '127.0.0.1', () => console.log(`Sign On-Call on http://127.0.0.1:${port}`));
