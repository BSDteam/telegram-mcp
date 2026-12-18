// store.mjs — shared SQLite store (node:sqlite, WAL mode).
// Tables: messages (inbox: trusted + temporary-trust rows), meta (poll offsets),
// events_outbox (event relay), untrusted_pool (temporary trust pool, runtime-managed).
// Consume uses BEGIN IMMEDIATE for exactly-once delivery across all server instances.

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import { DB_FILE, STATE_DIR, matchesEntrySet, untrustedTtlHours, retentionDays } from './config.mjs';

const MSG_COLUMNS = [
  'bot', 'update_id', 'message_id', 'date', 'chat_id', 'chat_type',
  'chat_title', 'from_id', 'from_username', 'from_first_name',
  'is_bot_sender', 'text', 'caption', 'untrusted',
];

let db;

/** Open (or create) the shared database and ensure all tables exist. */
export function open() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  try { fs.chmodSync(STATE_DIR, 0o700); } catch { /* best effort */ }
  db = new DatabaseSync(DB_FILE);
  db.exec('PRAGMA busy_timeout=5000');
  db.exec('PRAGMA journal_mode=WAL');
  db.exec(`CREATE TABLE IF NOT EXISTS messages (
    rowid INTEGER PRIMARY KEY AUTOINCREMENT,
    bot TEXT NOT NULL,
    update_id INTEGER NOT NULL,
    message_id INTEGER,
    date INTEGER,
    chat_id INTEGER,
    chat_type TEXT,
    chat_title TEXT,
    from_id INTEGER,
    from_username TEXT,
    from_first_name TEXT,
    is_bot_sender INTEGER NOT NULL DEFAULT 0,
    text TEXT,
    caption TEXT,
    untrusted INTEGER NOT NULL DEFAULT 0,
    delivered INTEGER NOT NULL DEFAULT 0,
    UNIQUE(bot, update_id)
  )`);
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.exec(`CREATE TABLE IF NOT EXISTS events_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    bot TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS untrusted_pool (
    bot TEXT NOT NULL,
    address TEXT NOT NULL,
    added_at INTEGER NOT NULL,
    expires_at INTEGER,
    UNIQUE(bot, address)
  )`);
  // Migration: databases predating the untrusted column
  const cols = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
  if (!cols.includes('untrusted')) {
    db.exec('ALTER TABLE messages ADD COLUMN untrusted INTEGER NOT NULL DEFAULT 0');
  }
  return db;
}

/** Close the database. */
export function close() {
  if (db) { db.close(); db = undefined; }
}

// ---------------------------------------------------------------- offsets --

export function getOffset(bot) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(`offset_${bot}`);
  return row ? Number(row.value) : 0;
}

export function setOffset(bot, value) {
  db.prepare(
    'INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(`offset_${bot}`, String(value));
}

// --------------------------------------------------------------- messages --

function storeValue(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}

function rowToMsg(row) {
  const m = {};
  for (const c of MSG_COLUMNS) m[c] = row[c];
  m.is_bot_sender = Boolean(row.is_bot_sender);
  m.untrusted = Boolean(row.untrusted);
  return m;
}

// NOT NULL integer columns that default to 0 when the caller omits them.
const ZERO_DEFAULT = new Set(['is_bot_sender', 'untrusted']);

/**
 * Insert a message into the inbox. Returns true if a new row was inserted,
 * false if it was a duplicate (INSERT OR IGNORE on UNIQUE(bot, update_id)).
 * The explicit `bot` argument is authoritative (m.bot is ignored for the column).
 */
export function storeMessage(bot, m) {
  const cols = MSG_COLUMNS.join(', ');
  const placeholders = MSG_COLUMNS.map(() => '?').join(', ');
  const values = MSG_COLUMNS.map((c) => {
    if (c === 'bot') return bot;
    const v = m[c];
    if (v === undefined || v === null) return ZERO_DEFAULT.has(c) ? 0 : null;
    return storeValue(v);
  });
  const r = db
    .prepare(`INSERT OR IGNORE INTO messages (${cols}) VALUES (${placeholders})`)
    .run(...values);
  return Number(r.changes) > 0;
}

/**
 * Read undelivered messages. Default: TRUSTED only (untrusted=0).
 * allowUntrusted=true ALSO returns temporary-trust rows (marked untrusted=true).
 */
export function peekMessages(bots, limit, allowUntrusted = false) {
  const filter = allowUntrusted ? 'delivered = 0' : 'delivered = 0 AND untrusted = 0';
  const out = {};
  for (const b of bots) {
    const rows = db
      .prepare(`SELECT ${MSG_COLUMNS.join(', ')} FROM messages WHERE bot = ? AND ${filter} ORDER BY rowid LIMIT ?`)
      .all(b, limit);
    out[b] = rows.map(rowToMsg);
  }
  return out;
}

/**
 * Read undelivered messages and mark them delivered atomically (BEGIN IMMEDIATE).
 * Exactly-once across all server instances. Returns { bot: [msgs] }.
 */
export function consumeMessages(bots, limit, allowUntrusted = false) {
  const filter = allowUntrusted ? 'delivered = 0' : 'delivered = 0 AND untrusted = 0';
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = {};
    let any = false;
    for (const b of bots) {
      const rows = db
        .prepare(`SELECT rowid, ${MSG_COLUMNS.join(', ')} FROM messages WHERE bot = ? AND ${filter} ORDER BY rowid LIMIT ?`)
        .all(b, limit);
      const ids = rows.map((r) => Number(r.rowid));
      if (ids.length > 0) {
        any = true;
        const ph = ids.map(() => '?').join(',');
        db.prepare(`UPDATE messages SET delivered = 1 WHERE rowid IN (${ph}) AND delivered = 0`).run(...ids);
      }
      out[b] = rows.map(rowToMsg);
    }
    if (any) db.exec('COMMIT');
    else db.exec('ROLLBACK');
    return out;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw e;
  }
}

/** Count undelivered messages per bot, split by trust tier. */
export function undeliveredCounts() {
  const rows = db.prepare(`SELECT bot,
    SUM(CASE WHEN untrusted = 0 THEN 1 ELSE 0 END) AS trusted,
    SUM(CASE WHEN untrusted = 1 THEN 1 ELSE 0 END) AS untrusted
    FROM messages WHERE delivered = 0 GROUP BY bot`).all();
  const out = {};
  for (const r of rows) out[r.bot] = { trusted: Number(r.trusted), untrusted: Number(r.untrusted) };
  return out;
}

// -------------------------------------------------- temporary trust pool --

/** Add (or refresh) a temporary trust pool address. ttlHours omitted → config default. */
export function poolAdd(bot, address, ttlHours) {
  const now = Math.floor(Date.now() / 1000);
  const hours = ttlHours != null ? ttlHours : untrustedTtlHours();
  const expires = now + Math.round(hours * 3600);
  db.prepare(`INSERT INTO untrusted_pool (bot, address, added_at, expires_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(bot, address) DO UPDATE SET added_at = excluded.added_at, expires_at = excluded.expires_at`)
    .run(bot, address, now, expires);
}

/** Remove a pool address (bot omitted → remove from all accounts). Returns true if removed. */
export function poolRemove(bot, address) {
  const r = bot != null
    ? db.prepare('DELETE FROM untrusted_pool WHERE bot = ? AND address = ?').run(bot, address)
    : db.prepare('DELETE FROM untrusted_pool WHERE address = ?').run(address);
  return Number(r.changes) > 0;
}

/** List pool entries (bot omitted → all accounts); marks expired ones. */
export function poolList(bot) {
  const now = Math.floor(Date.now() / 1000);
  const rows = bot != null
    ? db.prepare('SELECT bot, address, added_at, expires_at FROM untrusted_pool WHERE bot = ? ORDER BY added_at').all(bot)
    : db.prepare('SELECT bot, address, added_at, expires_at FROM untrusted_pool ORDER BY bot, address').all();
  return rows.map((r) => ({ ...r, expired: r.expires_at != null && r.expires_at <= now }));
}

/** Does any (non-expired) pool address of this bot match the message? */
export function poolMatches(bot, msg) {
  const now = Math.floor(Date.now() / 1000);
  const rows = db
    .prepare('SELECT address FROM untrusted_pool WHERE bot = ? AND (expires_at IS NULL OR expires_at > ?)')
    .all(bot, now);
  if (rows.length === 0) return false;
  return matchesEntrySet(rows.map((r) => r.address), {
    from_id: msg.from_id,
    from_username: msg.from_username,
    chat_id: msg.chat_id,
  });
}

/** Delete expired pool entries. Returns count removed. */
export function poolCleanup() {
  const now = Math.floor(Date.now() / 1000);
  return Number(db.prepare('DELETE FROM untrusted_pool WHERE expires_at IS NOT NULL AND expires_at <= ?').run(now).changes);
}

// ------------------------------------------------------------------ outbox --

/** Insert an event occurrence into the relay outbox. Returns true if new. */
export function outboxInsert(bot, eventId, payload) {
  const r = db
    .prepare('INSERT OR IGNORE INTO events_outbox (event_id, bot, payload, created_at) VALUES (?, ?, ?, ?)')
    .run(eventId, bot, JSON.stringify(payload), Math.floor(Date.now() / 1000));
  return Number(r.changes) > 0;
}

/** Fetch outbox rows with id > lastId, ordered by id. */
export function outboxFetchAfter(lastId, limit = 50) {
  return db
    .prepare('SELECT id, event_id, bot, payload FROM events_outbox WHERE id > ? ORDER BY id LIMIT ?')
    .all(lastId, limit);
}

/** Current max outbox id (used to skip history on relay start). */
export function outboxMaxId() {
  const row = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM events_outbox').get();
  return Number(row.m);
}

/** Delete outbox rows older than maxAgeSeconds (default 24h). Returns count removed. */
export function outboxCleanup(maxAgeSeconds = 86400) {
  const cutoff = Math.floor(Date.now() / 1000) - maxAgeSeconds;
  return Number(db.prepare('DELETE FROM events_outbox WHERE created_at < ?').run(cutoff).changes);
}

// --------------------------------------------------------------- retention --

/** Delete inbox messages older than the retention window. Returns count removed. */
export function messagesCleanup(days = retentionDays()) {
  const cutoff = Math.floor(Date.now() / 1000) - days * 86400;
  return Number(db.prepare('DELETE FROM messages WHERE date IS NOT NULL AND date < ?').run(cutoff).changes);
}