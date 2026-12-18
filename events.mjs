// events.mjs — MCP Events extension (SEP-3415) + shared-outbox relay.
//
// Relay rationale: OpenCode spawns one server process per directory context.
// An events/stream push subscription lives in ONE process (whichever OpenCode
// picked for the automation), while the Telegram poller (leader) may live in
// another. The SDK's emit() reaches push streams only in the emitting process,
// so EVERY process relays shared-outbox rows to its own local subscriptions.
// OpenCode deduplicates by eventId, so duplicate emissions are harmless.
//
// Housekeeping (outbox/pool/retention cleanup) lives in poller.mjs (leader only).

import * as z from 'zod/v4';
import { EventsExtension } from '@modelcontextprotocol/server/ext/events';
import { outboxFetchAfter, outboxMaxId } from './store.mjs';

export const events = new EventsExtension({
  onerror: (e) => console.error(`[telegram-bots] events error: ${e?.message}`),
});

/**
 * telegram.message — fires when a new message arrives at a configured account.
 * Minimal payload for triage; the agent fetches full content via get_new_messages.
 * untrusted=true marks tier-2 (temporary trust pool) senders — wake line shows ⚠️.
 */
export const tgMessage = events.registerEvent('telegram.message', {
  emitOnly: true,
  description: 'A new message arrived at a configured Telegram account (trusted allowlist or temporary trust pool)',
  inputSchema: z.object({ bot: z.string().optional() }),
  payloadSchema: z.object({
    bot: z.string(),
    chat_id: z.number(),
    message_id: z.number(),
    from_id: z.number().optional(),
    from_username: z.string().optional(),
    is_bot_sender: z.boolean(),
    text: z.string().max(4000).optional(),
    date: z.number(),
    untrusted: z.boolean().optional(),
  }),
  match: (ctx, event, args) => args?.bot === undefined || event.data.bot === args.bot,
});

// ------------------------------------------------------------------- relay --

let relayLastId = 0;
let relayTimer = null;
let relayRunning = false;

/** Start the relay worker: skip history, tick every 1s. */
export function startRelay() {
  relayLastId = outboxMaxId(); // only relay NEW events (history was emitted by whoever was alive)
  relayTimer = setInterval(relayTick, 1000);
}

export function stopRelay() {
  if (relayTimer) { clearInterval(relayTimer); relayTimer = null; }
}

async function relayTick() {
  if (relayRunning) return; // prevent overlap (a slow tick shouldn't stack)
  relayRunning = true;
  try {
    const rows = outboxFetchAfter(relayLastId, 50);
    for (const row of rows) {
      const id = Number(row.id);
      let data;
      try {
        data = JSON.parse(row.payload);
      } catch {
        relayLastId = id; // poison row: skip
        continue;
      }
      const ts = typeof data.date === 'number' ? new Date(data.date * 1000).toISOString() : undefined;
      try {
        await tgMessage.emit({ eventId: row.event_id, timestamp: ts, data });
      } catch (e) {
        // Poison event (schema/validation): skip it, don't block the relay
        console.error(`[telegram-bots] emit failed for ${row.event_id}: ${e?.message}`);
      }
      relayLastId = id;
    }
  } catch (e) {
    console.error(`[telegram-bots] relay error: ${e?.name}: ${e?.message}`);
  } finally {
    relayRunning = false;
  }
}