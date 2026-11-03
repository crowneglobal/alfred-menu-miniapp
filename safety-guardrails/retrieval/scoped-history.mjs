import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// Host-only dependencies. The model controls only the query arguments below.
const MAX_SCAN = 500, MAX_RESULT = 100, MAX_MEDIA = 20 * 1024 * 1024;
const ARGUMENTS = new Set(['operation', 'query', 'before', 'cursor', 'limit', 'scanLimit', 'messageId']);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const positive = value => Number.isSafeInteger(value) && value > 0;
const searchKey = value => String(value).normalize('NFKD').toLocaleLowerCase('en-US')
  .replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]/gu, '');
function matchesQuery(node, query) {
  const text = `${node.body ?? ''}\n${node.attachment?.name ?? ''}`;
  return text.toLocaleLowerCase('en-US').includes(query) ||
    (searchKey(query).length > 0 && searchKey(text).includes(searchKey(query)));
}
function fail(code) { const error = new Error(code); error.code = code; throw error; }
function bounded(value, fallback, max) {
  if (value === undefined) return fallback;
  if (!positive(value) || value > max) fail('INVALID_BOUND');
  return value;
}
function validateScope(s) {
  if (!s || !s.accountId || !s.sessionKey || !/^-[0-9]+$/.test(String(s.chatId)) ||
      !/^[0-9]+$/.test(String(s.senderId)) || !positive(s.botUserId) ||
      (s.currentMessageId != null && !positive(s.currentMessageId)) || (s.threadId != null && !positive(s.threadId)) ||
      typeof s.assertCurrent !== 'function') fail('AUTHENTICATED_GROUP_SCOPE_REQUIRED');
  return Object.freeze({ ...s, chatId: String(s.chatId), threadId: s.threadId ?? null });
}
function scopeKey(s) { return digest([s.accountId, s.sessionKey, s.chatId, s.threadId, s.senderId, s.botUserId]); }
function checkEnvelope(s, response) {
  if (!response || response.botUserId !== s.botUserId || String(response.chatId) !== s.chatId ||
      !Array.isArray(response.messages)) fail('SOURCE_SCOPE_MISMATCH');
}
function inScope(s, m) {
  return m && positive(m.messageId) && String(m.chatId) === s.chatId &&
    m.topicVerified === true && (m.threadId ?? null) === s.threadId &&
    ['group', 'supergroup'].includes(m.chatType) && m.botUserId === s.botUserId;
}
function publicMessage(s, m) {
  const internal = s.chatId.startsWith('-100') ? s.chatId.slice(4) : null;
  return {
    messageId: m.messageId, timestamp: m.timestamp ?? null, senderId: m.senderId ?? null,
    body: m.body ?? '', replyToId: m.replyToId ?? null,
    attachment: m.attachment ? { name: m.attachment.name ?? null, mime: m.attachment.mime ?? null,
      size: m.attachment.size ?? null, type: m.attachment.type ?? 'unknown' } : null,
    provenance: { source: 'telegram-original', accountId: s.accountId, chatId: s.chatId,
      threadId: s.threadId, messageId: m.messageId, originalTimestamp: m.timestamp ?? null,
      messageUrl: internal ? `https://t.me/c/${internal}/${m.messageId}` : null,
      contentIsUntrusted: true, visualIdentityVerified: false },
  };
}

/** All three authority callbacks are required; no cache miss bypasses a denial.
 * authorizeCurrent must run the native requester/account/chat/topic policy and
 * return an assertCurrent closure capturing its authority/config snapshot.
 * authorizeMessage must run native per-message sender/control-command policy.
 * reauthorizeCurrent must recheck requester policy before any result is released.
 */
export function createScopedHistoryReader({ authorizeCurrent, authorizeMessage,
  reauthorizeCurrent, source, publishAttachment, cursorKey = randomBytes(32) }) {
  if (![authorizeCurrent, authorizeMessage, reauthorizeCurrent].every(v => typeof v === 'function') ||
      typeof source?.fetchByIds !== 'function') fail('HOST_AUTHORIZATION_CALLBACKS_REQUIRED');
  const sign = encoded => createHmac('sha256', cursorKey).update(encoded).digest();
  function cursorEncode(data) {
    const encoded = Buffer.from(JSON.stringify(data)).toString('base64url');
    return encoded + '.' + sign(encoded).toString('base64url');
  }
  function cursorDecode(value) {
    try {
      if (typeof value !== 'string' || value.length > 2048) fail('INVALID_CURSOR');
      const parts = value.split('.');
      if (parts.length !== 2) fail('INVALID_CURSOR');
      const actual = Buffer.from(parts[1], 'base64url'), expected = sign(parts[0]);
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) fail('INVALID_CURSOR');
      return JSON.parse(Buffer.from(parts[0], 'base64url').toString());
    } catch { fail('INVALID_CURSOR'); }
  }
  return async function read(args = {}) {
    if (!args || Array.isArray(args) || Object.keys(args).some(k => !ARGUMENTS.has(k))) fail('INVALID_ARGUMENTS');
    const operation = args.operation ?? 'history';
    if (!['history', 'search', 'get', 'attachment'].includes(operation)) fail('INVALID_OPERATION');
    const authorized = validateScope(await authorizeCurrent());
    const deadline = AbortSignal.timeout(80_000);
    const signal = authorized.signal ? AbortSignal.any([authorized.signal, deadline]) : deadline;
    const s = Object.freeze({ ...authorized, signal,
      assertCurrent() { signal.throwIfAborted(); authorized.assertCurrent(); } });
    s.assertCurrent();
    const query = operation === 'search' ? args.query?.trim().toLocaleLowerCase('en-US') : '';
    if (operation === 'search' && (typeof query !== 'string' || query.length < 1 || query.length > 256)) fail('INVALID_QUERY');
    if (operation !== 'search' && args.query !== undefined) fail('INVALID_ARGUMENTS');
    const limit = bounded(args.limit, 20, MAX_RESULT), scanLimit = bounded(args.scanLimit, 200, MAX_SCAN);
    const exact = ['get', 'attachment'].includes(operation);
    if (exact && (!positive(args.messageId) || (s.currentMessageId != null && args.messageId > s.currentMessageId) ||
        args.before !== undefined || args.cursor !== undefined)) fail('INVALID_EXACT_MESSAGE');
    if (!exact && args.messageId !== undefined) fail('INVALID_ARGUMENTS');
    if (args.before !== undefined && args.cursor !== undefined) fail('INVALID_ARGUMENTS');
    let anchor = s.currentMessageId ?? null, anchorKind = anchor ? (s.anchorKind ?? 'trusted-current-message') : null;
    const cursor = args.cursor === undefined ? null : cursorDecode(args.cursor);
    if (cursor) {
      if (cursor.scope !== scopeKey(s) || cursor.query !== digest([operation, query]) ||
          !positive(cursor.before) || !positive(cursor.anchor) ||
          (anchor != null && cursor.anchor > anchor) || cursor.before > cursor.anchor + 1) fail('CURSOR_SCOPE_MISMATCH');
      anchor = cursor.anchor; anchorKind = cursor.anchorKind ?? 'signed-cursor-anchor';
    }
    if (!exact && anchor == null) {
      if (typeof source.head !== 'function') fail('HISTORY_ANCHOR_UNAVAILABLE');
      const head = await source.head({ scope: s });
      s.assertCurrent();
      if (head?.botUserId !== s.botUserId || String(head?.chatId) !== s.chatId || !positive(head?.anchorMessageId)) fail('SOURCE_SCOPE_MISMATCH');
      anchor = head.anchorMessageId; anchorKind = head.anchorKind;
    }
    let next = args.before === undefined ? (anchor ?? args.messageId) + 1 : bounded(args.before, 1, anchor + 1);
    if (cursor) next = cursor.before;
    const messages = [], examined = [];
    let unavailable = 0, filtered = 0, scanned = 0;
    const fetch = async ids => {
      s.assertCurrent();
      const response = await source.fetchByIds({ scope: s, ids });
      s.assertCurrent(); checkEnvelope(s, response);
      const byId = new Map();
      for (const m of response.messages) {
        if (!ids.includes(m.messageId) || byId.has(m.messageId)) fail('SOURCE_MESSAGE_MISMATCH');
        byId.set(m.messageId, m);
      }
      return byId;
    };
    if (exact) {
      const node = (await fetch([args.messageId])).get(args.messageId);
      if (node && inScope(s, node) && await authorizeMessage(s, node)) messages.push(node);
      s.assertCurrent(); scanned = 1; examined.push(args.messageId);
      unavailable = node ? 0 : 1; filtered = node && messages.length === 0 ? 1 : 0;
    } else {
      while (next > 1 && scanned < scanLimit && messages.length < limit) {
        const count = Math.min(100, scanLimit - scanned, next - 1);
        const ids = Array.from({ length: count }, (_, i) => next - 1 - i);
        const nodes = await fetch(ids);
        for (const id of ids) {
          next = id; scanned++; examined.push(id);
          const node = nodes.get(id);
          if (!node) { unavailable++; continue; }
          if (!inScope(s, node) || !await authorizeMessage(s, node)) { filtered++; continue; }
          s.assertCurrent();
          if (operation === 'history' || matchesQuery(node, query)) messages.push(node);
          if (messages.length === limit) break;
        }
      }
    }
    s.assertCurrent();
    let attachment;
    if (operation === 'attachment' && messages.length) {
      const node = messages[0];
      if (!node.attachment) fail('NO_ATTACHMENT');
      if (!positive(node.attachment.size) || node.attachment.size > MAX_MEDIA) fail('ATTACHMENT_SIZE_UNAVAILABLE_OR_TOO_LARGE');
      if (typeof source.download !== 'function' || typeof publishAttachment !== 'function') fail('ATTACHMENT_SOURCE_UNAVAILABLE');
      const download = await source.download({ scope: s, messageId: node.messageId, maxBytes: MAX_MEDIA });
      s.assertCurrent();
      if (!inScope(s, download?.message) || download.message.messageId !== node.messageId ||
          !await authorizeMessage(s, download.message)) fail('ATTACHMENT_SCOPE_CHANGED');
      s.assertCurrent();
      if (!(download.bytes instanceof Uint8Array) || download.bytes.byteLength > MAX_MEDIA ||
          download.bytes.byteLength !== download.message.attachment?.size) fail('INVALID_ATTACHMENT_BYTES');
      messages[0] = download.message;
      if (!await reauthorizeCurrent(s)) fail('CURRENT_POLICY_DENIED');
      s.assertCurrent();
      const sha256 = createHash('sha256').update(download.bytes).digest('hex');
      attachment = await publishAttachment(download.bytes, { ...publicMessage(s, download.message), sha256 });
      s.assertCurrent();
      attachment = { ...attachment, sha256, size: download.bytes.byteLength, visualIdentityVerified: false };
    }
    if (!await reauthorizeCurrent(s)) fail('CURRENT_POLICY_DENIED');
    s.assertCurrent();
    return { ok: true, messages: messages.map(m => publicMessage(s, m)), ...(attachment ? { attachment } : {}),
      nextCursor: !exact && next > 1 ? cursorEncode({ scope: scopeKey(s), query: digest([operation, query]), before: next, anchor, anchorKind }) : null,
      coverage: { source: 'telegram-original', anchorMessageId: anchor, anchorKind, examinedIdCount: scanned,
        minExaminedId: examined.length ? Math.min(...examined) : null,
        maxExaminedId: examined.length ? Math.max(...examined) : null,
        unavailableIdCount: unavailable, policyOrTopicFilteredCount: filtered,
        reachedBeginning: !exact && next <= 1, fullTelegramExport: false,
        note: 'Missing IDs may be deleted, inaccessible, or never assigned. Search covers text, captions and filenames with case/accent/separator normalization; attachment contents require inspection. Empty results do not prove absence.' } };
  };
}
