// One unsolicited comment per thread (DRO 2026-11-18, TRX Honda topic: "there's five comments after that good comment,
// just spam after fucking spam … What's the core issue"). In a group where Alfred runs without being named, each of the
// owner's comments starts its own run, so three quick lines to someone else drew five Alfred posts. Now: when a comment
// does not address Alfred, he may post once in that thread; every further post started by an unaddressed comment there
// is cancelled until someone names him, swipes one of his messages, or the thread has been quiet for six hours.
// Comments that address him, private chats, scheduled posts and anything whose starting comment is unknown are untouched.

const NAME_AT_SENTENCE_START = /(?:^|[.!?\n])\s*@?alfred(?:4bot)?\b(?!['’]s\b)(?!\s+bank\b)/i;
const NAME_AT_SENTENCE_END = /\balfred(?:4bot)?[^a-z0-9\n.!?]*(?:[.!?\n]|$)/i;
// Engine and bridge commands that open a ticket are requests too (config messages.groupChat.mentionPatterns).
const COMMAND = /^\s*(?:codex|claude|forge|fg|aa|astra)\b|\b(?:cc|cld)\b|^\s*new\s+session\s*$/i;

const chatOf = (value) => {
  const id = String(value ?? "").replace(/^telegram:/i, "").replace(/^(group|supergroup|channel|user):/i, "").split(":")[0];
  return /^-\d+$/.test(id) ? id : null;
};
const core = (content) => String(content ?? "").replace(/<footer>[\s\S]*?<\/footer>/gi, "").replace(/<[^>]+>/g, "").replace(/[*_`]/g, "").replace(/\s+/g, " ").trim();

export function addressesAlfred(event) {
  if (event?.wasMentioned === true || event?.explicitlyMentionedBot === true) return true;
  if (Array.isArray(event?.implicitMentionKinds) && event.implicitMentionKinds.length > 0) return true;
  const meta = event?.metadata ?? {};
  if (meta.wasMentioned === true) return true;
  // A swipe on one of Alfred's messages speaks to him. Every post in a forum topic "replies" to the topic's first
  // message, so a reply target equal to the topic id is not a swipe (12:46pm, a relayed WhatsApp line reopened the thread).
  const replyTo = String(meta.replyToId ?? event?.replyToId ?? ""), topic = String(event?.threadId ?? meta.threadId ?? "");
  if (/alfred/i.test(String(meta.replyToSender ?? event?.replyToSender ?? "")) && !(replyTo && replyTo === topic)) return true;
  const text = String(event?.content ?? "");
  if (/^callback_data:/.test(text)) return true; // a button tap is a request
  return /@alfred4bot\b/i.test(text) || NAME_AT_SENTENCE_START.test(text) || NAME_AT_SENTENCE_END.test(text) || COMMAND.test(text);
}

export function createUnsolicitedLimit({ log = () => {}, now = Date.now, quietMs = 6 * 60 * 60 * 1000, resendMs = 2 * 60 * 1000, untargetedMs = 10 * 60 * 1000, limit = 1 } = {}) {
  const inbound = new Map(); // "<chat>:<messageId>" -> { addressed, thread, at }
  const threads = new Map(); // "<chat>:<topic>" -> { count, at, passed: [{ text, at }] }
  const latest = new Map(); // "<chat>:<topic>" -> { last: inbound record, addressedAt }
  const remember = (map, key, value, max) => { map.delete(key); map.set(key, value); if (map.size > max) map.delete(map.keys().next().value); };

  // message_received: note whether the comment speaks to Alfred; one that does reopens the thread for him.
  function onReceived(event, ctx) {
    if ((ctx?.channelId ?? event?.channel ?? "telegram") !== "telegram") return;
    const chat = chatOf(ctx?.conversationId ?? event?.conversationId);
    const id = String(event?.messageId ?? event?.message_id ?? event?.id ?? "");
    if (!chat || !/^\d+$/.test(id) || event?.senderIsBot === true || event?.isBot === true) return;
    const thread = `${chat}:${event?.threadId ?? ""}`;
    const addressed = addressesAlfred(event);
    const record = { addressed, thread, at: now() };
    remember(inbound, `${chat}:${id}`, record, 4000);
    remember(latest, thread, { last: record, addressedAt: addressed ? now() : latest.get(thread)?.addressedAt ?? null }, 2000);
    if (addressed) threads.delete(thread);
  }

  // message_sending: a post started by an unaddressed comment passes once per thread, then is cancelled.
  function onSending(event, ctx) {
    if ((ctx?.channelId ?? event?.metadata?.channel) !== "telegram") return;
    const chat = chatOf(event?.to ?? ctx?.conversationId);
    if (!chat) return;
    let started = [ctx?.messageId, event?.replyToId].map((id) => (id != null && /^\d+$/.test(String(id)) ? inbound.get(`${chat}:${id}`) : null)).find(Boolean);
    if (!started) {
      // A post with no reply target and no starting comment (12:47pm, TRX Honda topic: two more answers went out this
      // way). In a live group conversation it belongs to the thread's newest comment, unless someone addressed Alfred
      // there in the last ten minutes. Scheduled jobs and sub-agents are never judged this way.
      const session = String(ctx?.sessionKey ?? "");
      const group = /:telegram:group:(-\d+)(?::topic:(\d+))?$/.exec(session);
      // The gateway's own "I couldn't confirm … reached this chat" notice carries no session at all.
      const notice = !session && /^I couldn['’]t confirm /.test(core(event?.content));
      if (!notice && (!group || group[1] !== chat || /:cron:|:subagent:|heartbeat/i.test(session))) return;
      const topic = event?.threadId ?? event?.metadata?.threadId ?? group?.[2] ?? "";
      const recent = latest.get(`${chat}:${topic}`) ?? latest.get(`${chat}:${group?.[2] ?? ""}`);
      if (!recent || now() - recent.last.at > untargetedMs || (recent.addressedAt != null && now() - recent.addressedAt < untargetedMs)) return;
      started = recent.last;
    }
    if (started.addressed) return;
    const text = core(event?.content);
    if (!text) return;
    const state = threads.get(started.thread);
    const live = state && now() - state.at < quietMs ? state : { count: 0, at: now(), passed: [] };
    // The same post coming through again (the reply-anchor resend, or the bridge's titled copy) is not a second post.
    const head = text.slice(0, 80);
    if (live.passed.some((p) => now() - p.at < resendMs && (p.text.includes(head) || text.includes(p.text.slice(0, 80))))) return;
    if (live.count >= limit) {
      log({ event: "unsolicited_limit_cancelled", chat, thread: started.thread, startedBy: String(ctx?.messageId ?? event?.replyToId ?? ""), content: text.slice(0, 300) });
      return { cancel: true, cancelReason: "unsolicited_limit" };
    }
    live.count += 1; live.at = now(); live.passed.push({ text, at: now() });
    remember(threads, started.thread, live, 2000);
    log({ event: "unsolicited_comment_passed", chat, thread: started.thread, startedBy: String(ctx?.messageId ?? event?.replyToId ?? "") });
  }

  return { onReceived, onSending, pending: () => ({ inbound: inbound.size, threads: threads.size }) };
}
