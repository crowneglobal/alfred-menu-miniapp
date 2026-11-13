import { OWNER_NAMES } from './owner-code.mjs';

const DEFAULT_TTL_MS = 60_000;
const MENU_COMMANDS = new Set(['g', 'guest', 'guests', 'w', 'wa', 'whatsapp']);

const bareChatId = value => {
  for (const part of String(value ?? '').split(':')) {
    if (/^[1-9]\d*$/.test(part)) return part;
  }
  return '';
};

const normalizedText = value => String(value ?? '')
  .replace(/^\*\*|\*\*$/g, '')
  .replace(/\s+/g, ' ')
  .trim()
  .toLowerCase();

const markerKind = text => {
  const normalized = normalizedText(text);
  if (MENU_COMMANDS.has(normalized)) return 'command';
  if (/^(?:🧳\s*)?guest chats$/.test(normalized)) return 'menu';
  return null;
};

const replyToId = event => event?.metadata?.replyToId
  ?? event?.metadata?.replyToMessageId
  ?? event?.metadata?.reply_to_id
  ?? event?.replyToId
  ?? null;

export function registerDirectMenuGuard(api, { now = () => Date.now(), ttlMs = DEFAULT_TTL_MS, log = () => {} } = {}) {
  const latest = new Map();
  const commandMessages = new Map();

  const sweep = () => {
    const cutoff = now() - ttlMs;
    for (const [key, marker] of latest) if (marker.at < cutoff) latest.delete(key);
    for (const [key, at] of commandMessages) if (at < cutoff) commandMessages.delete(key);
  };

  api.on('message_received', (event, ctx) => {
    if ((ctx?.channelId ?? event?.metadata?.channel) !== 'telegram') return;
    const chatId = bareChatId(ctx?.conversationId ?? event?.conversationId);
    const senderId = String(event?.senderId ?? ctx?.senderId ?? '');
    if (!OWNER_NAMES.has(chatId) || senderId !== chatId || event?.threadId != null) return;

    sweep();
    const kind = markerKind(event?.content);
    if (!kind) {
      latest.delete(chatId);
      return;
    }

    const messageId = String(event?.messageId ?? ctx?.messageId ?? '');
    latest.set(chatId, { at: now(), kind, messageId });
    if (kind === 'command' && messageId) commandMessages.set(`${chatId}:${messageId}`, now());
    log({ event: 'direct_menu_inbound_marked', chatId, messageId: messageId || null, kind });
  }, { priority: 3000 });

  api.on('message_sending', (event, ctx) => {
    if ((ctx?.channelId ?? event?.metadata?.channel) !== 'telegram') return;
    const chatId = bareChatId(event?.to ?? ctx?.conversationId);
    if (!OWNER_NAMES.has(chatId)) return;

    sweep();
    const parentId = replyToId(event);
    const parentIsCommand = parentId != null && commandMessages.has(`${chatId}:${String(parentId)}`);
    const marker = latest.get(chatId);
    const unanchoredMenuReply = parentId == null && marker && now() - marker.at <= ttlMs;
    if (!parentIsCommand && !unanchoredMenuReply) return;

    const reason = parentIsCommand ? 'direct_menu_command_reply' : `direct_${marker.kind}_followup`;
    log({
      event: 'direct_menu_ai_reply_blocked',
      chatId,
      replyToId: parentId == null ? null : String(parentId),
      reason,
      preview: String(event?.content ?? '').replace(/\s+/g, ' ').slice(0, 120),
    });
    return { cancel: true, cancelReason: reason };
  }, { priority: 3000 });
}

