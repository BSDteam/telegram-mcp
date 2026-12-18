// test_stdio.mjs — HERMETIC smoke test for the telegram-bots MCP server.
//
// Spawns server.mjs with a temp config/state dir, FAKE tokens and polling
// disabled (TELEGRAM_DISABLE_POLL=1): no network calls, no real secrets,
// no conflict with a live leader. Verifies:
//   1. server/discover handshake (2026-07-28 era)
//   2. events/list advertises telegram.message (push)
//   3. tools/list (8 tools)
//   4. list_bots (accounts, default flag, NO tokens, leader status)
//   5. manage_untrusted pool (add/list/remove, validation)
//   6. trust-tier reads: get_new_messages default = trusted only;
//      allow_untrusted:true adds marked temporary rows; consume semantics
//   7. outbox → push relay (event with untrusted marker)
//   8. send_file security negatives (allowlist / .env / .data / missing)
//   9. send_message target gate (non-allowlist target requires allow_untrusted)
//  10. set_bot_to_bot negatives (unknown account, missing param — no network)
//  11. unit: address classifier (config.mjs) + retention cleanup (store.mjs)
//  12. make-env script (human .env creator; piped fake answers, no network)
//
// Usage: node test_stdio.mjs   (Node 24; run via `npm test`)

import { spawn } from 'node:child_process';
import readline from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const NODE = process.execPath; // the node running this test (should be v24)
const SERVER = new URL('./server.mjs', import.meta.url).pathname;

// ------------------------------------------------------------ hermetic env --

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-bots-test-'));
const cfgFile = path.join(tmp, 'test.env');
const stateDir = path.join(tmp, 'data');
const dbPath = path.join(stateDir, 'telegram-inbox.db');
fs.writeFileSync(cfgFile, [
  '# hermetic test config — FAKE tokens, no network',
  'TG_ACCOUNTS=' + JSON.stringify([
    { id: 't1', token: '123456:FAKE-TOKEN-ONE', name: 'Test One', default: true, allowlist: ['11111', '@allowed_user'] },
    { id: 't2', token: '654321:FAKE-TOKEN-TWO', name: 'Test Two', allowlist: ['22222'] },
  ]),
  'TG_RETENTION_DAYS=30',
  'TG_UNTRUSTED_TTL_HOURS=24',
].join('\n') + '\n');
fs.chmodSync(cfgFile, 0o600);

process.env.TELEGRAM_BOTS_CONFIG = cfgFile;
process.env.TELEGRAM_BOTS_STATE_DIR = stateDir;
process.env.TELEGRAM_DISABLE_POLL = '1';

// ------------------------------------------------------------- test client --

const PV = 'io.modelcontextprotocol/protocolVersion';
const CC = 'io.modelcontextprotocol/clientCapabilities';
const CI = 'io.modelcontextprotocol/clientInfo';
const envelope = () => ({
  [PV]: '2026-07-28',
  [CC]: {},
  [CI]: { name: 'test-client', version: '1.0.0' },
});

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${extra ? ` — ${extra}` : ''}`); }
}

const child = spawn(NODE, [SERVER], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: {
    ...process.env,
    TELEGRAM_BOTS_CONFIG: cfgFile,
    TELEGRAM_BOTS_STATE_DIR: stateDir,
    TELEGRAM_DISABLE_POLL: '1',
  },
});
child.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));

const rl = readline.createInterface({ input: child.stdout });
const pending = new Map(); // id -> {resolve, reject}
const eventWaiters = []; // {eventId, resolve}

rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
    const p = pending.get(msg.id);
    if (p) { pending.delete(msg.id); p.resolve(msg); }
    return;
  }
  if (msg.method === 'notifications/events/event') {
    const evId = msg.params?.eventId;
    for (let i = 0; i < eventWaiters.length; i++) {
      if (eventWaiters[i].eventId === evId) {
        const w = eventWaiters.splice(i, 1)[0];
        w.resolve(msg.params);
        return;
      }
    }
  }
});

function request(method, params, timeoutMs = 8000) {
  const id = Math.floor(Math.random() * 1e9);
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { pending.delete(id); reject(new Error(`timeout: ${method}`)); }, timeoutMs);
    pending.set(id, { resolve: (m) => { clearTimeout(t); resolve(m); }, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
function callTool(name, args) {
  return request('tools/call', { name, arguments: args, _meta: envelope() })
    .then((r) => (r.result?.content?.[0]?.text) || JSON.stringify(r.error || r))
    .catch((e) => `{"ok":false,"error":"${e.message}"}`);
}
function waitForEvent(eventId, timeoutMs = 6000) {
  return new Promise((resolve) => {
    const w = { eventId, resolve };
    eventWaiters.push(w);
    setTimeout(() => {
      const i = eventWaiters.indexOf(w);
      if (i >= 0) { eventWaiters.splice(i, 1); resolve(null); }
    }, timeoutMs);
  });
}
const parse = (txt) => { try { return JSON.parse(txt); } catch { return null; } };

async function main() {
  await new Promise((r) => setTimeout(r, 800)); // let the server start

  console.log('\n=== 1. MODERN handshake (server/discover, 2026-07-28 envelope) ===');
  const discRes = await request('server/discover', { _meta: envelope() }).catch((e) => ({ error: { message: e.message } }));
  if (discRes.error) {
    check('modern server/discover', false, discRes.error.message);
  } else {
    const r = discRes.result || {};
    check('modern server/discover', true);
    check('supportedVersions includes 2026-07-28', Array.isArray(r.supportedVersions) && r.supportedVersions.includes('2026-07-28'));
    check('events capability advertised', r.capabilities?.extensions?.['io.modelcontextprotocol/events'] !== undefined);
  }

  console.log('\n=== 2. events/list ===');
  const listRes = await request('events/list', { _meta: envelope() }).catch((e) => ({ error: { message: e.message } }));
  if (listRes.error) {
    check('events/list returns telegram.message', false, listRes.error.message);
  } else {
    const tg = (listRes.result?.events || []).find((e) => e.name === 'telegram.message');
    check('events/list returns telegram.message', !!tg);
    check('delivery includes push', Array.isArray(tg?.delivery) && tg.delivery.includes('push'));
  }

  console.log('\n=== 3. tools/list ===');
  const toolsRes = await request('tools/list', { _meta: envelope() }).catch((e) => ({ error: { message: e.message } }));
  if (toolsRes.error) {
    check('tools/list', false, toolsRes.error.message);
  } else {
    const names = (toolsRes.result?.tools || []).map((t) => t.name).sort();
    console.log('  tools:', names.join(', '));
    check('8 tools registered', names.length === 8, `got ${names.length}`);
    for (const n of ['send_message', 'send_file', 'set_reaction', 'manage_untrusted', 'get_new_messages', 'list_bots', 'get_me', 'set_bot_to_bot']) {
      check(`has ${n}`, names.includes(n));
    }
  }

  console.log('\n=== 4. list_bots (accounts, no tokens, leader status) ===');
  const lb = parse(await callTool('list_bots', {}));
  check('list_bots returns ok', lb?.ok === true);
  check('accounts t1 + t2', lb?.accounts?.t1 && lb?.accounts?.t2);
  check('default account is t1', lb?.accounts?.t1?.default === true && lb?.accounts?.t2?.default !== true);
  check('account names shown', lb?.accounts?.t1?.name === 'Test One');
  check('NO tokens leaked in output', !(await callTool('list_bots', {})).includes('FAKE-TOKEN'));
  check('leader false (polling disabled)', lb?.leader === false);
  check('whitelist_mode strict', lb?.whitelist_mode === 'strict');
  check('retention_days 30', lb?.retention_days === 30);

  console.log('\n=== 5. manage_untrusted (temporary trust pool) ===');
  let r = parse(await callTool('manage_untrusted', { action: 'add', address: '33333' }));
  check('pool add numeric → ok', r?.ok === true && r?.added?.address === '33333' && r?.added?.bot === 't1');
  r = parse(await callTool('manage_untrusted', { action: 'add', address: '@Some_User' }));
  check('pool add @username → normalized lowercase', r?.ok === true && r?.added?.address === 'some_user');
  r = parse(await callTool('manage_untrusted', { action: 'add', address: 'bad address!!' }));
  check('pool add invalid address → error', r?.ok === false && /invalid address/.test(r?.error || ''));
  r = parse(await callTool('manage_untrusted', { action: 'list', bot: 't1' }));
  check('pool list shows 2 entries', Array.isArray(r?.pool) && r.pool.length === 2);
  r = parse(await callTool('manage_untrusted', { action: 'remove', address: '33333' }));
  check('pool remove → removed', r?.ok === true && r?.removed === true);
  r = parse(await callTool('manage_untrusted', { action: 'list', bot: 't1' }));
  check('pool list after remove → 1 entry', r?.pool?.length === 1);

  console.log('\n=== 6. trust-tier reads (get_new_messages) ===');
  const now = Math.floor(Date.now() / 1000);
  const dbw = new DatabaseSync(dbPath);
  const ins = dbw.prepare(`INSERT OR IGNORE INTO messages
    (bot, update_id, message_id, date, chat_id, chat_type, from_id, from_username, is_bot_sender, text, untrusted, delivered)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  ins.run('t1', 900001, 101, now, 11111, 'private', 11111, 'allowed_user', 0, 'trusted-msg', 0, 0);
  ins.run('t1', 900002, 102, now, 33333, 'private', 33333, 'some_user', 0, 'temp-msg', 1, 0);
  dbw.close();

  r = parse(await callTool('get_new_messages', { bot: 't1', consume: false }));
  check('default: trusted only (count 1)', r?.count === 1 && r?.messages?.t1?.[0]?.text === 'trusted-msg');
  check('default: trusted marked untrusted=false', r?.messages?.t1?.[0]?.untrusted === false);
  r = parse(await callTool('get_new_messages', { bot: 't1', consume: false, allow_untrusted: true }));
  check('allow_untrusted: count 2', r?.count === 2);
  check('allow_untrusted: temp row marked', r?.messages?.t1?.some((m) => m.text === 'temp-msg' && m.untrusted === true));
  r = parse(await callTool('get_new_messages', { bot: 't1', consume: true }));
  check('consume default marks trusted delivered', r?.count === 1);
  r = parse(await callTool('get_new_messages', { bot: 't1', consume: false }));
  check('after consume: default returns 0 trusted', r?.count === 0);

  console.log('\n=== 7. push relay (outbox → events/stream) ===');
  const streamId = Math.floor(Math.random() * 1e9);
  child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: streamId, method: 'events/stream',
    params: { name: 'telegram.message', arguments: {}, _meta: envelope() },
  }) + '\n');
  const fakeEventId = 'tg-test-999999';
  const db2 = new DatabaseSync(dbPath);
  db2.prepare('DELETE FROM events_outbox WHERE event_id = ?').run(fakeEventId);
  db2.prepare('INSERT INTO events_outbox (event_id, bot, payload, created_at) VALUES (?,?,?,?)')
    .run(fakeEventId, 't1', JSON.stringify({
      bot: 't1', chat_id: 33333, message_id: 202, is_bot_sender: false, date: now,
      text: 'relay-test-ping', untrusted: true,
    }), now);
  db2.close();
  const got = await waitForEvent(fakeEventId, 6000);
  check('relay delivered fake event via push stream', got !== null);
  check('event data matches', got?.data?.text === 'relay-test-ping');
  check('event untrusted marker relayed', got?.data?.untrusted === true);
  try {
    const db3 = new DatabaseSync(dbPath);
    db3.prepare('DELETE FROM events_outbox WHERE event_id = ?').run(fakeEventId);
    db3.close();
  } catch { /* ignore */ }

  console.log('\n=== 8. send_file security negatives ===');
  const SERVER_DIR = (await import('./config.mjs')).SERVER_DIR;
  const negFile = async (filePath) => callTool('send_file', { chat_id: '11111', file_path: filePath });
  check('send_file rejects path outside allowlist', (await negFile('/etc/passwd')).includes('outside allowlist'));
  check('send_file rejects .env (config with tokens)', (await negFile(path.join(SERVER_DIR, '.env'))).includes('denied'));
  check('send_file rejects .data state path', (await negFile(path.join(SERVER_DIR, '.data', 'inbox.db'))).includes('denied'));
  check('send_file rejects missing file', (await negFile(path.join(os.tmpdir(), 'tg-test-no-such-xyz.bin'))).includes('not found'));

  console.log('\n=== 9. send_message target gate ===');
  r = parse(await callTool('send_message', { chat_id: '99999', text: 'x' }));
  check('non-allowlist target without flag → gate error', r?.ok === false && /allow_untrusted/.test(r?.error || ''));

  console.log('\n=== 10. set_bot_to_bot negatives (no network) ===');
  r = parse(await callTool('set_bot_to_bot', { bot: 'no-such-account', enabled: true }));
  check('set_bot_to_bot unknown account → error', r?.ok === false && /unknown account/.test(r?.error || ''));
  const noEnabled = await callTool('set_bot_to_bot', {});
  check('set_bot_to_bot missing enabled → rejected', /enabled|invalid|required/i.test(noEnabled));

  console.log('\n=== 11. unit: classifier + retention ===');
  const cfg = await import('./config.mjs');
  cfg.load();
  const acc = cfg.getAccount('t1');
  check('classifier: numeric from_id match', cfg.isIncomingAllowed(acc, { from_id: 11111, from_username: null, chat_id: 11111 }) === true);
  check('classifier: username case-insensitive', cfg.isIncomingAllowed(acc, { from_id: 555, from_username: 'Allowed_User', chat_id: 555 }) === true);
  check('classifier: chat_id match (private)', cfg.isIncomingAllowed(acc, { from_id: null, from_username: null, chat_id: 11111 }) === true);
  check('classifier: stranger → not allowed', cfg.isIncomingAllowed(acc, { from_id: 777, from_username: 'evil', chat_id: 777 }) === false);
  check('isTrustedTarget: numeric + username', cfg.isTrustedTarget(acc, '11111') === true && cfg.isTrustedTarget(acc, '@Allowed_User') === true && cfg.isTrustedTarget(acc, '99999') === false);
  process.env.TG_ALLOWLIST_MODE = 'off';
  check('mode off → everyone allowed', cfg.isIncomingAllowed(acc, { from_id: 777, from_username: 'evil', chat_id: 777 }) === true);
  delete process.env.TG_ALLOWLIST_MODE;
  check('normalizePoolAddress', cfg.normalizePoolAddress('12345') === '12345' && cfg.normalizePoolAddress('@Some_User') === 'some_user');

  const storeMod = await import('./store.mjs');
  storeMod.open();
  const oldDate = now - 45 * 86400;
  storeMod.storeMessage('t1', { update_id: 800001, message_id: 301, date: oldDate, chat_id: 11111, untrusted: false });
  const removed = storeMod.messagesCleanup(30);
  check('retention: old row removed', removed >= 1);
  const still = storeMod.peekMessages(['t1'], 100, true);
  check('retention: recent rows kept', still.t1.every((m) => m.update_id !== 800001));
  storeMod.close();

  console.log('\n=== 12. make-env script (human .env creator) ===');
  const madeEnv = path.join(tmp, 'env-made');
  const repoDir = path.dirname(SERVER);
  const answers = ['main', 'Test Main', 'y', '123456:FAKE-ENV-TOKEN', 'n',
    '11111', '@allowed_user', '', 'n', '', '', ''].join('\n') + '\n';
  const mk = await new Promise((resolve) => {
    const p = spawn(NODE, [path.join(repoDir, 'scripts', 'make-env.mjs'), '--out', madeEnv]);
    let out = '';
    const to = setTimeout(() => { p.kill('SIGKILL'); resolve({ code: -1, out: out + '\n[timeout]' }); }, 15000);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => { clearTimeout(to); resolve({ code, out }); });
    p.stdin.write(answers);
    p.stdin.end();
  });
  check('make-env exits 0', mk.code === 0, `code=${mk.code} ${mk.out.slice(-120)}`);
  check('make-env creates .env with mode 600',
    fs.existsSync(madeEnv) && (fs.statSync(madeEnv).mode & 0o777) === 0o600);
  let madeAcc = null;
  try {
    const line = fs.readFileSync(madeEnv, 'utf8').split('\n').find((x) => x.startsWith('TG_ACCOUNTS='));
    madeAcc = JSON.parse(line.slice('TG_ACCOUNTS='.length));
  } catch { /* leave null */ }
  check('make-env writes valid registry (id, allowlist)',
    Array.isArray(madeAcc) && madeAcc[0]?.id === 'main' && madeAcc[0]?.default === true
    && madeAcc[0]?.allowlist?.includes('11111') && madeAcc[0]?.allowlist?.includes('@allowed_user'));
  check('make-env never echoes the token', !mk.out.includes('FAKE-ENV-TOKEN'));

  console.log('\n=== SUMMARY ===');
  console.log(`  passed: ${passed}, failed: ${failed}`);
  child.kill('SIGTERM');
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('test crashed:', e);
  child.kill('SIGTERM');
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(2);
});
