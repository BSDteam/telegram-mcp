#!/usr/bin/env node
// scripts/make-env.mjs — interactive .env creator for HUMANS (run it yourself
// in a terminal). Doctrine: tokens never pass through agent chat and are never
// echoed or logged — on a TTY the token is read with hidden input; on a pipe
// it is read silently (no echo). The file is written mode 600 and validated
// with the server's real parser (config.mjs).
//
// Usage: node scripts/make-env.mjs [--out <path>]
//   --out  target file (default: <repo>/.env)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// ------------------------------------------------------------------ args --
const argv = process.argv.slice(2);
let outArg = null;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--out' && argv[i + 1]) outArg = argv[++i];
  else if (argv[i].startsWith('--out=')) outArg = argv[i].slice(6);
}
const outPath = path.resolve(outArg || path.join(REPO_DIR, '.env'));

// ------------------------------------------------------------- line input --
// TTY: raw mode with per-char echo control (token hidden, backspace works).
// Non-TTY (pipe/tests): plain lines; a hidden prompt is read SILENTLY (the
// token must never appear on screen even when there is no terminal echo).
const isTTY = Boolean(process.stdin.isTTY);
let buf = '';
let hidden = false;
let warnedNonTTY = false;
let lineWaiter = null;
const lineQueue = [];

if (isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  for (const ch of chunk.toString()) {
    if (ch === '\r' || ch === '\n') {
      const line = buf;
      buf = '';
      const w = lineWaiter;
      if (w) { lineWaiter = null; w(line); } else lineQueue.push(line);
    } else if (ch === '\u0003') { // Ctrl-C (TTY raw mode)
      process.stdout.write('\n');
      finishInput();
      process.exit(130);
    } else if (ch === '\u007f' || ch === '\u0008') { // backspace
      if (buf) {
        buf = buf.slice(0, -1);
        if (isTTY && !hidden) process.stdout.write('\b \b');
      }
    } else {
      buf += ch;
      // Echo only on a TTY: with piped input ALL characters arrive before the
      // hidden prompt is asked, so echoing them could leak the token — with a
      // non-TTY stdin nothing is echoed at all.
      if (isTTY && !hidden) process.stdout.write(ch);
    }
  }
});

function finishInput() {
  try { if (isTTY) process.stdin.setRawMode(false); } catch { /* closed */ }
  process.stdin.removeAllListeners('data');
  process.stdin.pause();
}

function ask(question, opts = {}) {
  const { def, hide } = opts;
  hidden = Boolean(hide);
  if (hide && !isTTY && !warnedNonTTY) {
    warnedNonTTY = true;
    console.log('  ! stdin не терминал — токен вводится МОЛЧА (без эхо на экран).');
  }
  const suffix = def != null ? ` [${def}]` : '';
  process.stdout.write(`${question}${suffix}: `);
  return new Promise((resolve) => {
    const consume = (line) => {
      const v = line.trim();
      resolve(v === '' && def != null ? def : v);
    };
    if (lineQueue.length) consume(lineQueue.shift());
    else lineWaiter = consume;
  });
}

// ------------------------------------------------------------- validation --
const TOKEN_RE = /^[0-9]+:[A-Za-z0-9_-]+$/;          // Telegram bot token format
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;    // same as config.mjs
const ADDR_RE = /^(\d+|@[A-Za-z][A-Za-z0-9_]{0,31})$/;

async function collectAccount(n) {
  console.log(`\n--- Аккаунт #${n} ---`);
  let id;
  for (;;) {
    id = await ask('id аккаунта (параметр bot в инструментах)', { def: n === 1 ? 'main' : undefined });
    if (ID_RE.test(id)) break;
    console.log('  ! id должен быть 1-64 символа [A-Za-z0-9_-] — введи ещё раз');
  }
  const name = await ask('отображаемое имя (пусто = id)');
  const defAns = await ask('делать дефолтным? (Y/n)', n === 1 ? { def: 'y' } : {});
  const isDefault = /^y/i.test(defAns);

  let token;
  for (;;) {
    token = await ask('токен бота от @BotFather (ввод скрытый)', { hide: true });
    if (TOKEN_RE.test(token)) break;
    console.log('  ! формат токена: <bot_id>:<secret> (например 123456:AAE...) — введи ещё раз');
  }

  const verify = await ask('проверить токен через getMe? (y/N)');
  if (/^y/i.test(verify)) {
    // URL contains the token — never log it; only the safe result is shown.
    const info = await fetch(`https://api.telegram.org/bot${token}/getMe`)
      .then((r) => r.json())
      .catch((e) => ({ ok: false, description: `${e.name}: ${e.message}` }));
    if (info.ok) {
      console.log(`  ✓ токен валиден: ${info.result.first_name} (@${info.result.username}, id ${info.result.id})`);
    } else {
      console.log(`  ✗ токен не принят: ${info.error_code ?? ''} ${info.description ?? ''}`);
      console.log('    продолжаю — решение за человеком; токен можно исправить позже в .env');
    }
  }

  console.log('  allowlist — доверенные адреса (числовой id или @username), по одному в строке;');
  console.log('  пустая строка — закончить ввод.');
  const allowlist = [];
  for (;;) {
    const entry = await ask('  адрес');
    if (entry === '') break;
    if (!ADDR_RE.test(entry)) {
      console.log('    ! не похоже на числовой id или @username — пропущено');
      continue;
    }
    allowlist.push(entry);
  }

  console.log(`  ✓ аккаунт '${id}' добавлен (allowlist: ${allowlist.length} адресов)`);
  return { id, token, name: name || id, default: isDefault, allowlist };
}

// ------------------------------------------------------------------ main --
async function main() {
  console.log('telegram-bots — создание .env (интерактивно)');
  console.log(`Целевой файл: ${outPath}`);
  console.log('Доктрина: токены не эхоятся и не логируются; файл gitignored, режим 600.\n');

  if (fs.existsSync(outPath)) {
    const ok = await ask('Файл уже существует — перезаписать? (y/N)');
    if (!/^y/i.test(ok)) {
      console.log('Отменено.');
      finishInput();
      process.exit(0);
    }
  }

  const accounts = [];
  for (;;) {
    accounts.push(await collectAccount(accounts.length + 1));
    const more = await ask('\nДобавить ещё аккаунт? (y/N)');
    if (!/^y/i.test(more)) break;
  }

  if (accounts.filter((a) => a.default).length > 1) {
    console.log('Ошибка: больше одного дефолтного аккаунта — исправь .env вручную.');
    finishInput();
    process.exit(1);
  }

  console.log('\n--- Опции (пустой ввод = значение по умолчанию) ---');
  const retention = await ask('TG_RETENTION_DAYS (хранение входящих, дней)', { def: '30' });
  const ttl = await ask('TG_UNTRUSTED_TTL_HOURS (TTL временного пула, часов)', { def: '24' });
  const mode = await ask('TG_ALLOWLIST_MODE (strict|off)', { def: 'strict' });
  if (mode === 'off') {
    console.log('  ! ВНИМАНИЕ: off = ВСЕ входящие считаются доверенными (по доктрине — только с явного одобрения человека).');
  }

  const lines = [
    '# telegram-bots config — created by scripts/make-env.mjs',
    `# ${new Date().toISOString().slice(0, 10)} — tokens: never echo/log; file is gitignored (mode 600).`,
    `TG_ACCOUNTS=${JSON.stringify(accounts)}`,
    `TG_RETENTION_DAYS=${retention}`,
    `TG_UNTRUSTED_TTL_HOURS=${ttl}`,
    `TG_ALLOWLIST_MODE=${mode}`,
    '',
  ];
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, lines.join('\n'), { mode: 0o600 });
  fs.chmodSync(outPath, 0o600);
  console.log(`\n✓ .env записан: ${outPath} (режим 600)`);

  // Self-check with the server's REAL parser (validates ids/tokens/defaults).
  try {
    process.env.TELEGRAM_BOTS_CONFIG = outPath;
    const cfg = await import('../config.mjs');
    cfg.load();
    console.log('✓ конфиг проверен парсером сервера (config.mjs): OK');
    console.log('\nИтого (без токенов):');
    for (const a of accounts) {
      console.log(`  ${a.id}${a.default ? ' (default)' : ''} — name '${a.name}', allowlist ${a.allowlist.length}: ${JSON.stringify(a.allowlist)}`);
    }
    console.log('\nНе забудь: после изменений .env MCP-сервер нужно перезапустить.');
  } catch (e) {
    console.log(`✗ парсер сервера отклонил конфиг: ${e.message}`);
    finishInput();
    process.exit(1);
  }
  finishInput();
  process.exit(0);
}

main().catch((e) => {
  console.error('script crashed:', e?.message || e);
  finishInput();
  process.exit(2);
});
