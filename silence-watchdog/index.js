import { appendFileSync, readFileSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { createWatchdog } from './core.js';

const LEDGER = join(homedir(), 'AlfredCode/Alfred-System', 'alfred-coding-bridge', 'tasks.json');
// Exact origin first. A swipe-started ticket (anchoredBySwipe/bugSwipe) is keyed to the quoted
// comment, not the owner's swipe, so it is matched by place, owner and creation after the swipe.
function ticketFor(p) {
  const host = globalThis[Symbol.for('alfred.coding-bridge.host-ticket')]?.(p);
  if (host) return host;
  try {
    const tasks = JSON.parse(readFileSync(LEDGER, 'utf-8')).tasks ?? [];
    const exact = tasks.filter(t => t.origin?.chatId === p.chatId && String(t.origin?.messageId) === p.messageId).at(-1);
    if (exact || !p.sessionKey) return exact ?? null;
    return tasks.filter(t => t.origin?.sessionKey === p.sessionKey && t.senderId === p.senderId && (t.anchoredBySwipe || t.bugSwipe) &&
      Date.parse(t.createdAt) >= p.at - 5_000).at(-1) ?? null;
  } catch { return null; }
}

// The coding bridge publishes its bug-ticket opener here (same gateway process); absent = alert only.
const OPEN_BUG = Symbol.for('alfred.coding-bridge.open-bug');

const LOG = join(import.meta.dirname, 'watchdog-log.jsonl');
const logLine = obj => { try { appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), ...obj }) + '\n'); } catch {} };

export function register(api) {
  const runtime = api?.runtime;
  const cfg = api?.config;
  // Alerts go straight to the Telegram adapter, past the spam guard (accepted: at most one
  // alert and one ticket per chat while a watchdog ticket is open).
  async function sendText(to, text, extra) {
    const adapter = await runtime?.channel?.outbound?.loadAdapter?.('telegram');
    if (!adapter?.sendText) throw new Error('telegram adapter unavailable');
    return adapter.sendText({ cfg, to: String(to), text, accountId: 'default', ...extra });
  }
  const dog = createWatchdog({
    ticketFor,
    updateTicket: request => {
      const update = globalThis[Symbol.for('alfred.coding-bridge.watchdog-update')];
      if (typeof update !== 'function') throw new Error('coding bridge stream updater not registered');
      return update(request);
    },
    openBug: request => {
      const open = globalThis[OPEN_BUG];
      if (typeof open !== 'function') throw new Error('coding bridge bug opener not registered');
      return open(request);
    },
    // 2026-10-27 (Fio): alerts stay in the originating group; no DM copy.
    send: (p, text) => sendText(p.chatId, text, { threadId: p.topicId ?? null, replyToId: p.messageId }),
    log: (event, p, detail) => logLine({ event, chatId: p.chatId, topicId: p.topicId, messageId: p.messageId, detail: String(detail ?? '') }),
  });
  api.on('reply_dispatch', (event, ctx) => { try { dog.onDispatch(event, ctx); } catch (e) { logLine({ event: 'dispatch_error', error: String(e?.message ?? e) }); } }, { priority: 900 });
  api.on('message_sent', (event, ctx) => { try { dog.onSent(event, ctx); } catch {} });
  api.on('before_agent_run', (_e, ctx) => { dog.onAgentStart(ctx); return undefined; });
  api.on('after_tool_call', (event, ctx) => { try { dog.onTool(event, ctx); } catch {} });
  api.on('agent_end', (_e, ctx) => dog.onAgentEnd(ctx));
  console.log('[silence-watchdog] registered ✓ (2 min alert, 10 min reason, one #Bug ticket per chat)');
}
