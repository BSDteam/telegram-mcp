// telegram.mjs — Telegram Bot API helpers: HTTP calls, update extraction, file path validation.
// Security: tokens come from config (.env TG_ACCOUNTS) and are never echoed in tool
// output, error messages, or logs. The request URL (which contains the token) is never logged.

import fs from 'node:fs';
import path from 'node:path';
import { getAccount, fileAllowDirs } from './config.mjs';

/**
 * Call a Bot API method as the given account. Never leaks the token in results or errors.
 * @param {string} accountId - account id from config
 * @param {string} method - Bot API method name
 * @param {object} params - method parameters
 * @param {number} httpTimeout - request timeout in seconds
 * @param {AbortSignal} [externalSignal] - abort on shutdown
 */
export async function api(accountId, method, params = {}, httpTimeout = 35, externalSignal) {
  const account = getAccount(accountId);
  const token = account?.token;
  if (!token) {
    return { ok: false, error_code: 400, description: `no token configured for account '${accountId}'` };
  }
  const url = `https://api.telegram.org/bot${token}/${method}`;
  const timeoutSignal = AbortSignal.timeout(httpTimeout * 1000);
  const signal = externalSignal ? AbortSignal.any([externalSignal, timeoutSignal]) : timeoutSignal;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal,
    });
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      // Non-JSON response (e.g. 502 HTML) — truncate, never include the URL
      return { ok: false, error_code: res.status, description: text.slice(0, 200) };
    }
  } catch (e) {
    // Re-throw shutdown aborts so the caller can exit cleanly
    if (externalSignal?.aborted) throw e;
    // Network/timeout error — never include the URL (contains the token)
    return { ok: false, error_code: -1, description: `${e?.name}: ${e?.message}` };
  }
}

/** Extract a message dict from a Telegram update; returns null for non-message updates. */
export function extractMessage(upd, accountId) {
  const m = upd.message || upd.edited_message;
  if (!m) return null;
  const chat = m.chat || {};
  const frm = m.from || {};
  return {
    bot: accountId,
    update_id: upd.update_id,
    message_id: m.message_id,
    date: m.date,
    chat_id: chat.id,
    chat_type: chat.type,
    chat_title: chat.title || chat.username || null,
    from_id: frm.id ?? null,
    from_username: frm.username ?? null,
    from_first_name: frm.first_name ?? null,
    is_bot_sender: Boolean(frm.is_bot),
    text: m.text ?? null,
    caption: m.caption ?? null,
    untrusted: false,
  };
}

// ------------------------------------------------------- file sending (send_file) --

// Never sendable even inside an allowed dir: config (tokens), secrets, state (db).
// Checked lexically (before resolution) AND again on the resolved real path
// (the second check catches symlinks pointing into denied paths).
function denyReason(p) {
  if (path.basename(p) === '.env') return '.env (config with tokens)';
  if (p.includes(`${path.sep}.secrets${path.sep}`)) return '.secrets/';
  if (p.includes(`${path.sep}.data${path.sep}`)) return '.data/';
  return null;
}

// Bot API upload caps (bytes): photos 10MB, documents 50MB.
export const FILE_SIZE_LIMITS = {
  photo: 10 * 1024 * 1024,
  voice: 10 * 1024 * 1024,
  document: 50 * 1024 * 1024,
  audio: 50 * 1024 * 1024,
  video: 50 * 1024 * 1024,
  animation: 50 * 1024 * 1024,
};
const EXT_KIND = {
  '.jpg': 'photo', '.jpeg': 'photo', '.png': 'photo',
  '.gif': 'animation',
  '.mp3': 'audio', '.m4a': 'audio', '.flac': 'audio', '.wav': 'audio',
  '.oga': 'voice', '.opus': 'voice',
  '.mp4': 'video', '.mov': 'video', '.mkv': 'video', '.webm': 'video',
};

/** Map a file path to a send* kind by extension; unknown extensions → document. */
export function kindFromPath(p) {
  return EXT_KIND[path.extname(p).toLowerCase()] || 'document';
}

/**
 * Resolve and validate a file path for upload. Rejects: config/secret/state paths,
 * missing files, non-regular files, paths outside the allowlist (config:
 * TELEGRAM_FILE_ALLOW_DIRS, default: server dir + os.tmpdir()), and symlink escapes.
 * Returns { real, size }.
 */
export function resolveAllowedFilePath(p) {
  const abs = path.resolve(p);
  // Lexical deny first: works even for non-existent paths, short-circuits secrets
  const deny1 = denyReason(abs);
  if (deny1) throw new Error(`path denied: ${deny1} is never sendable`);
  let real;
  try {
    real = fs.realpathSync(abs);
  } catch {
    throw new Error(`file not found: ${abs}`);
  }
  const st = fs.statSync(real);
  if (!st.isFile()) throw new Error(`not a regular file: ${abs}`);
  // Allowlist check on the real path (symlink escapes land outside allowed roots)
  const dirs = fileAllowDirs();
  let allowed = false;
  for (const root of dirs) {
    let rr;
    try {
      rr = fs.realpathSync(root);
    } catch {
      continue; // root itself missing
    }
    if (real === rr || real.startsWith(rr + path.sep)) {
      allowed = true;
      break;
    }
  }
  if (!allowed) throw new Error(`path outside allowlist (${dirs.join(', ')}): ${abs}`);
  // Deny again on the resolved path (symlink escape into .env / .secrets / .data)
  const deny2 = denyReason(real);
  if (deny2) throw new Error(`path denied: ${deny2} is never sendable`);
  return { real, size: st.size };
}

/** Multipart upload (sendPhoto/sendDocument/...). Same no-token-leak contract as api(). */
export async function apiForm(accountId, method, fileField, fields, fileBuf, fileName, httpTimeout = 180, externalSignal) {
  const account = getAccount(accountId);
  const token = account?.token;
  if (!token) {
    return { ok: false, error_code: 400, description: `no token configured for account '${accountId}'` };
  }
  const url = `https://api.telegram.org/bot${token}/${method}`;
  const timeoutSignal = AbortSignal.timeout(httpTimeout * 1000);
  const signal = externalSignal ? AbortSignal.any([externalSignal, timeoutSignal]) : timeoutSignal;
  try {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
    form.append(fileField, new Blob([fileBuf]), fileName);
    const res = await fetch(url, { method: 'POST', body: form, signal });
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      // Non-JSON response (e.g. 502 HTML) — truncate, never include the URL
      return { ok: false, error_code: res.status, description: text.slice(0, 200) };
    }
  } catch (e) {
    if (externalSignal?.aborted) throw e;
    // Network/timeout error — never include the URL (contains the token)
    return { ok: false, error_code: -1, description: `${e?.name}: ${e?.message}` };
  }
}