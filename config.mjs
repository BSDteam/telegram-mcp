// config.mjs — doctrine-driven configuration for the telegram-bots MCP server.
//
// Doctrine (.env with a JSON account registry):
//   TG_ACCOUNTS=[{"id":"a","token":"…","name":"…","default":true,
//                 "allowlist":["123456789","@your_username"]}, …]
//     id        — account identifier used in tool calls (bot param)
//     token     — Telegram bot token (NEVER echoed or logged)
//     name      — human-readable label (defaults to id)
//     default   — true marks the account used when a tool omits `bot`
//     allowlist — trusted accounts allowed to communicate: numeric ids
//                 (users/bots; in private chats chat_id == user id) or @usernames
//   TG_ALLOWLIST_MODE=strict|off — 'off' accepts ALL incoming as trusted.
//                 HUMAN-ONLY setting: the agent must never toggle it itself.
//   TG_RETENTION_DAYS=30        — inbox retention for hourly housekeeping
//   TG_UNTRUSTED_TTL_HOURS=24  — default TTL for temporary trust pool entries
//   TELEGRAM_FILE_ALLOW_DIRS=d1:d2 — send_file allowlist (default: server dir + os.tmpdir())
//   TELEGRAM_DISABLE_POLL=1    — tests: skip leader loop (no network polling)
//
// Paths (process env only — they bootstrap the config file location):
//   TELEGRAM_BOTS_CONFIG    — config file   (default: <server dir>/.env)
//   TELEGRAM_BOTS_STATE_DIR — state dir    (default: <server dir>/.data, mode 700)
//
// Process env vars override .env file values. Config loads once at startup;
// .env changes require a server restart.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));

// ------------------------------------------------------------------ paths --

export const ENV_FILE = process.env.TELEGRAM_BOTS_CONFIG?.trim() || path.join(SERVER_DIR, '.env');
export const STATE_DIR = process.env.TELEGRAM_BOTS_STATE_DIR?.trim() || path.join(SERVER_DIR, '.data');
export const DB_FILE = path.join(STATE_DIR, 'telegram-inbox.db');
export const LOCK_FILE = path.join(STATE_DIR, 'telegram-poll.lock');

// --------------------------------------------------------------- .env file --

let fileVars = {};

function parseEnvFile(file) {
  const raw = {};
  if (!fs.existsSync(file)) return raw;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#') || !t.includes('=')) continue;
    const i = t.indexOf('=');
    raw[t.slice(0, i).trim()] = t.slice(i + 1).trim();
  }
  return raw;
}

/** Effective value: process env wins over .env file. */
function get(key, fallback) {
  const p = process.env[key];
  if (p !== undefined && p !== '') return p;
  const f = fileVars[key];
  if (f !== undefined && f !== '') return f;
  return fallback;
}

/** Positive-integer option (process env wins over .env file). */
function intFrom(key, fallback) {
  const v = get(key, undefined);
  if (v === undefined) return fallback;
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// ------------------------------------------------------- account registry --

let accounts = [];
let defaultId = null;
let loaded = false;

export function load() {
  if (loaded) return;
  fileVars = parseEnvFile(ENV_FILE);
  const rawAccounts = get('TG_ACCOUNTS', undefined);
  if (rawAccounts === undefined) {
    throw new Error(`missing TG_ACCOUNTS (expected in ${ENV_FILE} or process env) — see .env.example`);
  }
  let parsed;
  try {
    parsed = JSON.parse(rawAccounts);
  } catch {
    // Deliberately do NOT echo the value (it contains tokens)
    throw new Error('TG_ACCOUNTS is not valid JSON (value not echoed for security)');
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error('TG_ACCOUNTS must be a non-empty JSON array of account objects');
  }
  accounts = parsed.map((e, i) => {
    if (!e || typeof e !== 'object' || Array.isArray(e)) throw new Error(`TG_ACCOUNTS[${i}] is not an object`);
    const id = String(e.id ?? '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) {
      throw new Error(`TG_ACCOUNTS[${i}].id must be 1-64 chars of [A-Za-z0-9_-]`);
    }
    const token = typeof e.token === 'string' ? e.token.trim() : '';
    if (!token) throw new Error(`TG_ACCOUNTS[${i}] (id '${id}'): missing token`);
    const name = typeof e.name === 'string' && e.name.trim() ? e.name.trim() : id;
    const isDefault = e.default === true;
    const allowlist = Array.isArray(e.allowlist) ? e.allowlist.map((x) => String(x).trim()).filter(Boolean) : [];
    return { id, token, name, isDefault, allowlist };
  });
  const lowers = accounts.map((a) => a.id.toLowerCase());
  if (new Set(lowers).size !== lowers.length) throw new Error('TG_ACCOUNTS: duplicate account ids');
  const defaults = accounts.filter((a) => a.isDefault);
  if (defaults.length > 1) throw new Error('TG_ACCOUNTS: at most one account may be marked default');
  defaultId = defaults.length ? defaults[0].id : accounts[0].id;
  loaded = true;
}

export function accountIds() { load(); return accounts.map((a) => a.id); }

export function getAccount(id) {
  load();
  const exact = accounts.find((a) => a.id === id);
  if (exact) return exact;
  const l = String(id).toLowerCase();
  return accounts.find((a) => a.id.toLowerCase() === l) || null;
}

export function getDefaultAccount() { load(); return getAccount(defaultId); }

/** Tool param resolution: omitted → default account; unknown id → friendly error. */
export function resolveAccount(idOrUndefined) {
  load();
  if (idOrUndefined === undefined || idOrUndefined === null || idOrUndefined === '') return getDefaultAccount();
  const a = getAccount(idOrUndefined);
  if (!a) throw new Error(`unknown account '${idOrUndefined}' (configured: ${accounts.map((x) => x.id).join(', ')})`);
  return a;
}

// ------------------------------------------------------------------ options --

export function whitelistMode() {
  const m = String(get('TG_ALLOWLIST_MODE', 'strict')).toLowerCase();
  return m === 'off' || m === 'disabled' ? 'off' : 'strict';
}

export function retentionDays() {
  return intFrom('TG_RETENTION_DAYS', 30);
}

export function untrustedTtlHours() {
  return intFrom('TG_UNTRUSTED_TTL_HOURS', 24);
}

export function fileAllowDirs() {
  const v = get('TELEGRAM_FILE_ALLOW_DIRS', '');
  const raw = v || `${SERVER_DIR}${path.delimiter}${os.tmpdir()}`;
  return raw.split(path.delimiter).map((s) => s.trim()).filter(Boolean);
}

export function isPollDisabled() {
  return get('TELEGRAM_DISABLE_POLL', '') === '1';
}

// -------------------------------------------------------- address matching --

/** Normalize an entry: numeric id → 'n:<id>'; @username/bare → 'u:<lower>'. Invalid → null. */
export function normalizeEntry(s) {
  const t = String(s ?? '').trim();
  if (/^[0-9]+$/.test(t)) return `n:${t}`;
  const un = t.replace(/^@/, '').toLowerCase();
  if (/^[a-z][a-z0-9_]{3,31}$/.test(un)) return `u:${un}`;
  return null;
}

/** Validate + normalize a pool address for storage: numeric id or bare lowercase username. */
export function normalizePoolAddress(s) {
  const t = String(s ?? '').trim();
  if (/^[0-9]+$/.test(t)) return t;
  const un = t.replace(/^@/, '').toLowerCase();
  if (/^[a-z][a-z0-9_]{3,31}$/.test(un)) return un;
  throw new Error(`invalid address '${t}': expected a numeric id or @username`);
}

/**
 * Entry-set vs message/target matching.
 * Numeric entries match from_id / chat_id; username entries match from_username / username.
 */
export function matchesEntrySet(entries, msg) {
  for (const raw of entries) {
    const e = normalizeEntry(raw);
    if (!e) continue;
    if (e[0] === 'n') {
      const num = e.slice(2);
      if (msg.from_id != null && String(msg.from_id) === num) return true;
      if (msg.chat_id != null && String(msg.chat_id) === num) return true;
    } else {
      const un = e.slice(2);
      if (msg.from_username && msg.from_username.toLowerCase() === un) return true;
      if (msg.username && msg.username.toLowerCase() === un) return true;
    }
  }
  return false;
}

/** Tier 1 (trusted): incoming sender in account allowlist (mode 'off' → everyone). */
export function isIncomingAllowed(account, msg) {
  if (whitelistMode() === 'off') return true;
  return matchesEntrySet(account.allowlist, {
    from_id: msg.from_id,
    from_username: msg.from_username,
    chat_id: msg.chat_id,
  });
}

/** Send target gate: is chat_id (numeric string or @username) in the account allowlist? */
export function isTrustedTarget(account, chatIdStr) {
  if (whitelistMode() === 'off') return true;
  const t = String(chatIdStr).trim();
  const probe = /^[0-9]+$/.test(t) ? { chat_id: t } : { username: t.replace(/^@/, '') };
  return matchesEntrySet(account.allowlist, probe);
}