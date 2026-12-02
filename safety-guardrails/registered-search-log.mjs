import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

// 1D3: every history read by a registered (non-owner) user is recorded for the owners,
// and Alfred tells Darren about it in his private chat (1D3c).
export const OWNERS = new Set(['1078092674', '6623841750']);
export const DARREN_CHAT_ID = '1078092674';
export const LOG_PATH = join(process.env.HOME || '', 'AlfredCode/Alfred-System', 'extensions', 'safety-guardrails', 'registered-search-log.jsonl');

export function logRegisteredUse({ senderId, chatId, threadId, tool, action, query, url }, { path = process.env.SAFETY_REGISTERED_SEARCH_LOG || LOG_PATH, now = () => new Date().toISOString() } = {}) {
  if (OWNERS.has(String(senderId))) return null;
  const entry = { at: now(), senderId: String(senderId), chatId, threadId: threadId ?? null, tool, action,
    ...(query ? { query: String(query).slice(0, 256) } : {}), ...(url ? { url: String(url).slice(0, 200) } : {}) };
  try { appendFileSync(path, JSON.stringify(entry) + '\n', { mode: 0o600 }); } catch { /* logging must never block the read */ }
  return entry;
}

const botToken = cfg => {
  const t = cfg?.channels?.telegram;
  const token = t?.accounts?.default?.botToken ?? t?.botToken;
  return typeof token === 'string' && /^[1-9]\d*:[A-Za-z0-9_-]+$/.test(token) ? token : null;
};

async function botCall(fetchImpl, token, method, params) {
  const res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params), redirect: 'error' });
  const body = await res.json();
  return body?.ok === true ? body.result : null;
}

export function describeEntry(entry, { who, where } = {}) {
  const what = entry.action === 'search' && entry.query ? `searched for "${entry.query}"`
    : entry.url ? `opened the link ${entry.url}` : `used history ${entry.action}`;
  const topic = entry.threadId ? ` (topic ${entry.threadId})` : '';
  return `🔎 Registered user ${who ?? entry.senderId} (Telegram ID ${entry.senderId}) ${what} in ${where ?? entry.chatId}${topic}.`;
}

// Fire-and-forget: a failed notice never fails the user's read. Plain text only (no parse_mode),
// so a query can't inject formatting or links.
export async function notifyDarren(cfg, entry, { fetchImpl = globalThis.fetch } = {}) {
  if (!entry) return false;
  const token = botToken(cfg);
  if (!token) return false;
  try {
    const [member, chat] = await Promise.all([
      botCall(fetchImpl, token, 'getChatMember', { chat_id: entry.chatId, user_id: Number(entry.senderId) }).catch(() => null),
      botCall(fetchImpl, token, 'getChat', { chat_id: entry.chatId }).catch(() => null),
    ]);
    const u = member?.user;
    const who = u ? [u.first_name, u.last_name].filter(Boolean).join(' ') + (u.username ? ` (@${u.username})` : '') : null;
    const where = chat?.title ? `"${chat.title}"` : null;
    return Boolean(await botCall(fetchImpl, token, 'sendMessage', { chat_id: DARREN_CHAT_ID, text: describeEntry(entry, { who, where }), disable_web_page_preview: true }));
  } catch { return false; }
}
