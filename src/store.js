// Incident rooms and their timelines. D1 on Cloudflare, memory under Node.

// Sign-Speak keeps job results for 30 days; reuse an avatar video for 20.
export const CACHE_MS = 20 * 24 * 3600 * 1000;

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, title TEXT NOT NULL, glossary TEXT NOT NULL DEFAULT '{}', created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS events (room TEXT NOT NULL, seq INTEGER NOT NULL, ts INTEGER NOT NULL, kind TEXT NOT NULL, author TEXT, role TEXT, text TEXT, plain TEXT, source TEXT, meta TEXT NOT NULL DEFAULT '{}', PRIMARY KEY (room, seq));
CREATE TABLE IF NOT EXISTS cache (k TEXT PRIMARY KEY, v TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS hits (k TEXT PRIMARY KEY, n INTEGER NOT NULL, reset INTEGER NOT NULL);
`;

const row = (r) => r && ({
  seq: r.seq, ts: r.ts, kind: r.kind, author: r.author, role: r.role, text: r.text,
  plain: r.plain, source: r.source, meta: typeof r.meta === 'string' ? JSON.parse(r.meta || '{}') : (r.meta || {}),
});

export class MemoryStore {
  constructor() { this.rooms = new Map(); this.events = new Map(); this.cache = new Map(); this.hits = new Map(); }
  async createRoom(room) { this.rooms.set(room.id, { ...room }); this.events.set(room.id, []); return room; }
  async getRoom(id) { const r = this.rooms.get(id); return r ? { ...r, glossary: { ...r.glossary } } : null; }
  async setGlossary(id, g) { const r = this.rooms.get(id); if (r) r.glossary = { ...g }; }
  async addEvent(roomId, ev) {
    const list = this.events.get(roomId); if (!list) throw new Error('no such room');
    const e = { ...ev, seq: list.length + 1, ts: ev.ts || Date.now(), meta: ev.meta || {} };
    list.push(e); return { ...e, meta: { ...e.meta } };
  }
  async patchMeta(roomId, seq, patch) {
    const e = (this.events.get(roomId) || []).find((x) => x.seq === seq);
    if (e) e.meta = { ...e.meta, ...patch };
    return e ? { ...e.meta } : null;
  }
  async listEvents(roomId, after = 0, limit = 200) { return (this.events.get(roomId) || []).filter((e) => e.seq > after).slice(0, limit).map((e) => ({ ...e, meta: { ...e.meta } })); }
  async cacheGet(k, maxAgeMs = CACHE_MS) { const c = this.cache.get(k); return c && Date.now() - c.ts < maxAgeMs ? c.v : null; }
  async cacheSet(k, v) { this.cache.set(k, { v, ts: Date.now() }); }
  async hit(k, windowSec, limit, now = Date.now()) {
    const h = this.hits.get(k);
    if (!h || h.reset <= now) { this.hits.set(k, { n: 1, reset: now + windowSec * 1000 }); return true; }
    h.n += 1; return h.n <= limit;
  }
}

export class D1Store {
  constructor(db) { this.db = db; }
  async init() { for (const s of SCHEMA.split(';').map((x) => x.trim()).filter(Boolean)) await this.db.prepare(s).run(); }
  async createRoom(room) {
    await this.db.prepare('INSERT INTO rooms (id, title, glossary, created) VALUES (?, ?, ?, ?)')
      .bind(room.id, room.title, JSON.stringify(room.glossary || {}), room.created || Date.now()).run();
    return room;
  }
  async getRoom(id) {
    const r = await this.db.prepare('SELECT * FROM rooms WHERE id = ?').bind(id).first();
    return r ? { id: r.id, title: r.title, glossary: JSON.parse(r.glossary || '{}'), created: r.created } : null;
  }
  async setGlossary(id, g) { await this.db.prepare('UPDATE rooms SET glossary = ? WHERE id = ?').bind(JSON.stringify(g), id).run(); }
  async addEvent(roomId, ev) {
    const ts = ev.ts || Date.now();
    // Next seq computed in the same statement so two writers can't collide silently
    // (the primary key rejects a duplicate and we retry once).
    for (let i = 0; i < 3; i++) {
      try {
        const r = await this.db.prepare(
          `INSERT INTO events (room, seq, ts, kind, author, role, text, plain, source, meta)
           VALUES (?1, (SELECT COALESCE(MAX(seq), 0) + 1 FROM events WHERE room = ?1), ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) RETURNING *`,
        ).bind(roomId, ts, ev.kind, ev.author || null, ev.role || null, ev.text || null, ev.plain || null, ev.source || null, JSON.stringify(ev.meta || {})).first();
        return row(r);
      } catch (e) { if (i === 2) throw e; }
    }
  }
  async patchMeta(roomId, seq, patch) {
    const r = await this.db.prepare('SELECT meta FROM events WHERE room = ? AND seq = ?').bind(roomId, seq).first();
    if (!r) return null;
    const meta = { ...JSON.parse(r.meta || '{}'), ...patch };
    await this.db.prepare('UPDATE events SET meta = ? WHERE room = ? AND seq = ?').bind(JSON.stringify(meta), roomId, seq).run();
    return meta;
  }
  async listEvents(roomId, after = 0, limit = 200) {
    const { results } = await this.db.prepare('SELECT * FROM events WHERE room = ? AND seq > ? ORDER BY seq LIMIT ?').bind(roomId, after, limit).all();
    return results.map(row);
  }
  async cacheGet(k, maxAgeMs = CACHE_MS) { const r = await this.db.prepare('SELECT v FROM cache WHERE k = ? AND ts > ?').bind(k, Date.now() - maxAgeMs).first(); return r ? r.v : null; }
  async cacheSet(k, v) { await this.db.prepare('INSERT OR REPLACE INTO cache (k, v, ts) VALUES (?, ?, ?)').bind(k, v, Date.now()).run(); }
  async hit(k, windowSec, limit, now = Date.now()) {
    const r = await this.db.prepare(
      `INSERT INTO hits (k, n, reset) VALUES (?1, 1, ?2)
       ON CONFLICT(k) DO UPDATE SET n = CASE WHEN reset <= ?3 THEN 1 ELSE n + 1 END,
                                    reset = CASE WHEN reset <= ?3 THEN ?2 ELSE reset END
       RETURNING n`,
    ).bind(k, now + windowSec * 1000, now).first();
    return r.n <= limit;
  }
}
