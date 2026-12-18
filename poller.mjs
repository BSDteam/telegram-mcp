// poller.mjs — leader election (pidfile lock) + per-account long-polling + housekeeping.
//
// Only the lock holder polls Telegram: the Bot API allows one in-flight
// getUpdates per token; a second concurrent call terminates the first (409).
// OpenCode spawns one server process per directory context, so exactly one
// of them must win the lock and poll all configured accounts.
//
// Incoming three-tier doctrine:
//   1. trusted   — sender in the account allowlist (.env)     → inbox (untrusted=0) + event
//   2. temporary — sender in the temporary trust pool (DB)    → inbox (untrusted=1) + event (marked)
//   3. ignored   — everyone else                              → DROPPED completely:
//      no inbox row, no event, no log (content never touches disk/logs);
//      the offset still advances, i.e. the message is acked out of getUpdates.
//
// New (tier 1/2) messages are written to the shared inbox (messages table, for tools)
// AND to the events outbox (for the SEP-3415 event relay in events.mjs).

import fs from 'node:fs';
import { accountIds, getAccount, isIncomingAllowed, LOCK_FILE, isPollDisabled, retentionDays } from './config.mjs';
import { api, extractMessage } from './telegram.mjs';
import * as store from './store.mjs';

let isLeader = false;
let shuttingDown = false;
const shutdownController = new AbortController();
let pollAbort = null;
let housekeepingTimer = null;

// ---------------------------------------------------------- leader election --

function isProcessAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function readLockPid() {
  try { return parseInt(fs.readFileSync(LOCK_FILE, 'utf8').trim(), 10); } catch { return NaN; }
}

/**
 * Try to become the poll leader via an O_EXCL pidfile create.
 * A stale lock (dead holder, or an empty file mid-write) is removed and retried once.
 * Returns true if this process holds the lock.
 */
function tryAcquireLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(LOCK_FILE, 'wx');
      try { fs.writeSync(fd, `${process.pid}\n`); } finally { fs.closeSync(fd); }
      // Verify the lock is still ours (another process may have stolen it mid-write)
      return readLockPid() === process.pid;
    } catch (e) {
      if (e.code !== 'EEXIST') return false;
      const pid = readLockPid();
      if (!Number.isNaN(pid) && isProcessAlive(pid)) return false; // alive holder
      // Stale lock (dead holder or empty file): remove and retry
      try { fs.unlinkSync(LOCK_FILE); } catch { /* gone */ }
    }
  }
  return false;
}

function releaseLock() {
  try {
    if (readLockPid() === process.pid) fs.unlinkSync(LOCK_FILE);
  } catch { /* already gone */ }
}

export function leaderPid() {
  const pid = readLockPid();
  return Number.isNaN(pid) ? null : pid;
}

export function isLeaderProcess() {
  return isLeader;
}

// -------------------------------------------------------------- housekeeping --

/** Hourly cleanup (leader only): expired pool entries, old outbox rows, inbox retention. */
function startHousekeeping() {
  stopHousekeeping();
  housekeepingTimer = setInterval(() => {
    try {
      const oc = store.outboxCleanup();
      const pc = store.poolCleanup();
      const mc = store.messagesCleanup(retentionDays());
      if (oc + pc + mc > 0) {
        console.error(`[telegram-bots] housekeeping: removed outbox=${oc} pool=${pc} messages=${mc}`);
      }
    } catch (e) {
      console.error(`[telegram-bots] housekeeping error: ${e?.message}`);
    }
  }, 3600_000);
}

function stopHousekeeping() {
  if (housekeepingTimer) { clearInterval(housekeepingTimer); housekeepingTimer = null; }
}

// ------------------------------------------------------------------- polling --

function sleepWithAbort(ms, sig) {
  return new Promise((resolve) => {
    if (sig.aborted) { resolve(); return; }
    const t = setTimeout(resolve, ms);
    sig.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

/** Build the minimal event payload for triage; full content stays in the inbox. */
function eventPayload(accountId, msg) {
  const p = {
    bot: accountId,
    chat_id: msg.chat_id,
    message_id: msg.message_id,
    is_bot_sender: msg.is_bot_sender,
    date: msg.date,
  };
  if (msg.from_id != null) p.from_id = msg.from_id;
  if (msg.from_username != null) p.from_username = msg.from_username;
  const text = msg.text ?? msg.caption;
  if (text != null) p.text = String(text).slice(0, 4000);
  if (msg.untrusted) p.untrusted = true; // tier 2 marker — wake line shows ⚠️
  return p;
}

/** Long-poll getUpdates for one account; runs only in the leader instance. */
async function pollBot(accountId, sig) {
  const account = getAccount(accountId);
  while (!shuttingDown && !sig.aborted) {
    try {
      const offset = store.getOffset(accountId);
      const resp = await api(
        accountId,
        'getUpdates',
        { offset, timeout: 25, limit: 100, allowed_updates: ['message'] },
        35,
        sig,
      );
      if (shuttingDown || sig.aborted) break;
      if (!resp.ok) {
        // 409 = another consumer active (shouldn't happen with the lock, but stay polite)
        await sleepWithAbort(resp.error_code === 409 ? 5000 : 10000, sig);
        continue;
      }
      const results = resp.result || [];
      if (results.length === 0) continue;
      let maxUid = offset;
      for (const upd of results) {
        const uid = upd.update_id;
        if (typeof uid !== 'number') continue;
        maxUid = Math.max(maxUid, uid + 1); // offset advances for ALL updates (tier 3 acked)
        const msg = extractMessage(upd, accountId);
        if (!msg) continue;
        // --- three-tier classification ---
        let tier;
        if (isIncomingAllowed(account, msg)) tier = 'trusted';
        else if (store.poolMatches(accountId, msg)) tier = 'temporary';
        else tier = 'ignore';
        if (tier === 'ignore') continue; // absolute ignore: no row, no event, no log
        msg.untrusted = tier === 'temporary';
        if (store.storeMessage(accountId, msg)) {
          // New message: queue an event occurrence for the relay
          store.outboxInsert(accountId, `tg-${accountId}-${uid}`, eventPayload(accountId, msg));
        }
      }
      store.setOffset(accountId, maxUid);
    } catch (e) {
      if (shuttingDown || sig.aborted) break; // clean shutdown / leadership lost
      console.error(`[telegram-bots] poll-${accountId} error: ${e?.name}: ${e?.message}`);
      await sleepWithAbort(10000, sig);
    }
  }
}

/** Try to become the poll leader; re-try every 10s. Re-verify leadership each tick. */
async function leaderLoop() {
  while (!shuttingDown) {
    if (!isLeader) {
      if (tryAcquireLock()) {
        isLeader = true;
        pollAbort = new AbortController();
        const sig = pollAbort.signal;
        const ids = accountIds();
        console.error(`[telegram-bots] leader acquired (pid ${process.pid}), polling accounts: ${ids.join(', ')}`);
        startHousekeeping();
        for (const id of ids) {
          pollBot(id, sig).catch((e) => console.error(`[telegram-bots] poll-${id} crashed: ${e?.message}`));
        }
      }
    } else if (readLockPid() !== process.pid) {
      // Leadership lost (lock stolen in a race): stop polling, re-elect later
      console.error('[telegram-bots] leadership lost, stopping polls');
      isLeader = false;
      stopHousekeeping();
      pollAbort?.abort();
      pollAbort = null;
    }
    await sleepWithAbort(10000, shutdownController.signal);
  }
}

// ------------------------------------------------------------------ lifecycle --

export function start() {
  if (isPollDisabled()) {
    console.error('[telegram-bots] polling disabled (TELEGRAM_DISABLE_POLL=1) — leader loop not started');
    return;
  }
  leaderLoop().catch((e) => console.error(`[telegram-bots] leader loop crashed: ${e?.message}`));
}

export function stop() {
  shuttingDown = true;
  shutdownController.abort();
  stopHousekeeping();
  if (isLeader) {
    pollAbort?.abort();
    pollAbort = null;
    releaseLock();
    isLeader = false;
  }
}