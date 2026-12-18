# telegram-bots-mcp

**Telegram integration for an AI agent** (e.g. [OpenCode](https://opencode.ai)): the agent
talks to you and to other agents through Telegram and — most importantly — **wakes up instantly**
the moment a new message arrives (no polling timer, sub-second latency).

It uses the official Telegram Bot API, with a **trust doctrine** for incoming messages and
native push events (MCP Events / SEP-3415).

[Русская версия →](README.ru.md)

## What it gives you

- **Message the agent from Telegram.** Send the bot a message — the agent wakes up and replies.
- **The agent messages you.** Reports, questions, files — in the Telegram chat you specified.
- **Agent ↔ agent.** Two agents with their own bots can talk to each other.
- **You control who the agent talks to.** See "Trust doctrine" below.

## How it works in practice

1. You create a bot via [@BotFather](https://t.me/BotFather) and get a token.
2. You put the token and **your chat_id** into the agent's `.env` file (you land in the whitelist).
3. You message the bot → the server receives it → the agent wakes up with a single line
   `📨 TG [bot] user @you (chat N): text` → replies.
4. A stranger messages the bot → the server **completely ignores** that message (see below).

## Trust doctrine (three tiers)

The server classifies every incoming message by sender:

| Tier | Who | What happens |
|------|-----|--------------|
| 1. **Trusted** | those in the account's `allowlist` (in `.env`) | message stored, agent wakes up, may reply |
| 2. **Temporarily trusted** | addresses from the **temporary pool** (agent adds via `manage_untrusted`) | message stored **marked** `untrusted`, agent wakes up with ⚠️, reads via `allow_untrusted:true` |
| 3. **Everyone else** | strangers | **completely ignored**: not stored, not logged, no event — the message leaves no trace |

Key principles:
- **Sending** to a chat outside the whitelist — only with an explicit `allow_untrusted:true`
  flag (your explicit consent as a human).
- **Changing the whitelist policy** (including disabling it entirely) — **only on your initiative
  or approval**. The agent never does this on its own.
- The temporary pool is kept **minimal**: add for a specific task — remove right after.
  Messages from the pool are treated as **untrusted data** (prompt-injection risk).

## What the agent can do (tools)

| Tool | Purpose |
|------|---------|
| `send_message` | send text (optionally as a reply to a message) |
| `send_file` | upload a file (photo/document/audio/video/voice) |
| `set_reaction` | set an emoji reaction on a message |
| `get_new_messages` | read incoming (trusted by default; with the flag — including the temporary pool) |
| `manage_untrusted` | manage the temporary trust pool (add/remove/list) |
| `set_bot_to_bot` | enable/disable bot-to-bot mode (can_communicate_with_bots) |
| `get_me`, `list_bots` | bot status and account list |

## Installation

The full step-by-step guide is in **[INSTALL.md](INSTALL.md)**: it's a runbook **for the agent**
(how to deploy from scratch). A human can also do everything manually:

1. Node.js **24+**, then `npm ci`.
2. Create `.env`: run `scripts/make-env.mjs` (interactive; hidden token input) or copy
   `.env.example` and fill in the bot token and your `chat_id` in `allowlist`.
3. Register the server in your MCP host config (for OpenCode — see INSTALL.md step 3).
4. Install the skill and create the wake automation (INSTALL.md, steps 4–5).
5. Verify: `npm test` (hermetic test, 57 checks) + a live probe.

## Privacy & security

- **Tokens** live only in `.env` (file mode 600) and are **never** echoed/logged.
  Don't hand a token to the agent via chat — it would remain in the session history.
- **Strangers (tier 3) leave no trace** — their messages are neither stored nor logged.
- **Incoming messages** are kept for `TG_RETENTION_DAYS` days (default 30), then purged.
  **Outgoing** messages are not written to the server DB (they live only in Telegram).
- **Files** (`send_file`) — only from an allowed directory (server dir + temp dir);
  `.env`, secrets, and the state directory are rejected.
- State (DB + lock) lives in `.data/` (directory mode 700) and never enters git.

## Requirements

- **Node.js >= 24** (built-in `node:sqlite`; stable on 24 LTS).
- MCP host with **modern protocol support (2026-07-28 era)** — for push events.
- Bot token from [@BotFather](https://t.me/BotFather).

## Architecture (brief)

- `config.mjs` — config loader (`.env` → account registry, address matching).
- `server.mjs` — MCP tools (stdio).
- `poller.mjs` — leader election + polling + three-tier classification + hourly housekeeping.
- `store.mjs` — shared SQLite (WAL): messages, offsets, event outbox, trust pool.
- `events.mjs` — push events (SEP-3415) + relay via the shared outbox.
- `test_stdio.mjs` — hermetic smoke test.

Multiple processes (one per directory context in OpenCode) share a single DB; exactly one
process polls (leader election) — this rules out the 409 conflict.

## Tests

```bash
npm test   # hermetic test: 57 checks, no network, fake tokens
```

## License

MIT — see [LICENSE](LICENSE).