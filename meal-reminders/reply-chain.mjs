// Keeps each reminder pointed at the last thing that happened in its own thread,
// and moves the next reminder when someone says when they will get back.
// Fixed rules only: no model reads the messages, and nothing is posted.
import fs from 'node:fs';
import path from 'node:path';
import { holdUntil, holdTrigger } from './smart-actions.mjs';

const MAX_LINKS = 3000, ANSWER_WINDOW = 15 * 60000, MAX_DAYS = 30;
const WORDS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7 };

/** "in 3 days", "en dos semanas", "next week" -> days. Anything vaguer returns null. */
export function daysFromText(text) {
  const t = String(text ?? '').toLowerCase();
  const m = /(?:^|[^\p{L}\d])(?:in|en|dentro de)\s+(\d{1,2}|a|an|one|two|three|four|five|six|seven|un|una|uno|dos|tres|cuatro|cinco|seis|siete)\s+(days?|d[ií]as?|weeks?|semanas?)(?![\p{L}\d])/u.exec(t);
  let days = null;
  if (m) days = (WORDS[m[1]] ?? Number(m[1])) * (/^(w|s)/.test(m[2]) ? 7 : 1);
  else if (/(?:^|[^\p{L}])(?:next week|(?:la\s+)?pr[oó]xima semana|semana que viene)(?![\p{L}])/u.test(t)) days = 7;
  return Number.isInteger(days) && days >= 1 && days <= MAX_DAYS ? days : null;
}
/** Once a reminder's thread has moved, the long first wording is spam (DRO 2026-11-17): keep its
 *  opening sentence and ask for the one blocker. The swipe-reply already carries the context. */
export const BLOCKER_ASK = 'Still open. What is the one thing blocking it?';
export function shortReminderText(text) {
  const t = String(text ?? '').trim();
  if (t.length <= 160 || t.includes(BLOCKER_ASK) || /\{N\}|\{VALUE\}/.test(t)) return null;
  const first = (/^[\s\S]{1,120}?[.!?](?=\s|$)/.exec(t)?.[0] ?? t.slice(0, 100).replace(/\s+\S*$/, '') + '.').replace(/\s+/g, ' ').trim();
  return `${first} ${BLOCKER_ASK}`;
}
const chatOf = value => /-?\d{5,}/.exec(String(value ?? ''))?.[0];

export function createReplyChain(deps) {
  const { lookup, rpc, resolveBot, readRecord, payloadForRecord, now = Date.now, file, tapLog, log = () => {} } = deps;
  let links = null;           // "account|chat|message" -> reminder id
  const awaiting = new Map(); // session -> the reminder whose thread Alfred is answering
  let probes = 0;
  const load = () => { if (!links) { try { links = new Map(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { links = new Map(); } } return links; };
  const save = () => {
    while (links.size > MAX_LINKS) links.delete(links.keys().next().value);
    try { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); fs.writeFileSync(file, JSON.stringify([...links]), { mode: 0o600 }); } catch {}
  };
  const note = entry => { if (!tapLog) return; try { fs.mkdirSync(path.dirname(tapLog), { recursive: true, mode: 0o700 }); fs.appendFileSync(tapLog, JSON.stringify(entry) + '\n', { mode: 0o600 }); } catch {} };
  const key = (account, chat, message) => `${account}|${chat}|${message}`;

  function reminderFor(account, chat, threadId, messageId) {
    const known = load().get(key(account, chat, messageId));
    if (known) return known;
    const bot = String(resolveBot(account) ?? '');
    if (!/^[1-9]\d*$/.test(bot)) return null;
    const b = lookup({ channel: 'telegram', accountId: account, to: chat, threadId: threadId ?? (chat.startsWith('-') ? 1 : undefined), messageId: String(messageId), botUserId: bot });
    return b?.status === 'bound' && String(b.botId) === bot && b.jobId ? b.jobId : null;
  }
  /** One checked write: the reminder's own chat only, same saved text, new reply target and/or hold. */
  async function change(jobId, chat, { replyToId, days }) {
    const job = await rpc('cron.get', { id: jobId }), record = readRecord(job);
    if (!record || job.enabled !== true || String(job.delivery?.to) !== chat) return null;
    const patch = {};
    if (replyToId && record.replyToId !== String(replyToId)) {
      const short = record.rotation || record.media ? null : shortReminderText(record.text);
      if (short) note({ at: now(), action: 'shortened', jobId, chatId: chat, original: record.text });
      patch.payload = payloadForRecord({ ...record, replyToId: String(replyToId), ...(short ? { text: short } : {}) });
    }
    let until;
    if (days && job.trigger?.once !== true) { until = holdUntil(now(), days); patch.trigger = holdTrigger(until); }
    if (!Object.keys(patch).length) return { replyToId: record.replyToId };
    await rpc('cron.update', { id: job.id, expectedConfigRevision: job.configRevision, patch });
    const verified = await rpc('cron.get', { id: job.id }), saved = readRecord(verified);
    if (patch.payload && saved?.replyToId !== String(replyToId)) throw Error('reply target not confirmed');
    if (patch.trigger && verified.trigger?.script !== patch.trigger.script) throw Error('hold not confirmed');
    return { replyToId: saved?.replyToId, until };
  }

  return {
    /** A person replied inside a reminder's thread. */
    async onReceived(event, ctx) {
      // Shape probe (2026-11-17): the first 40 events record field NAMES and id shapes only, never text,
      // so a silent mismatch between this hook and the gateway's real event can be seen.
      if (probes < 40 && tapLog) { probes++; try {
        const shape = v => v == null ? null : String(v).replace(/\d/g, '9').slice(0, 40);
        fs.mkdirSync(path.dirname(tapLog), { recursive: true, mode: 0o700 });
        fs.appendFileSync(path.join(path.dirname(tapLog), 'probe.jsonl'), JSON.stringify({ at: now(), eventKeys: Object.keys(event ?? {}), ctxKeys: Object.keys(ctx ?? {}),
          channelId: ctx?.channelId ?? null, conversation: shape(ctx?.conversationId), from: shape(event?.from), account: ctx?.accountId ?? null,
          hasReply: event?.replyToId != null, metaReply: event?.metadata?.replyToId != null, hasMessageId: event?.messageId != null, thread: shape(event?.threadId) }) + '\n', { mode: 0o600 });
      } catch {} }
      // The gateway does not always fill ctx.channelId, and reply facts can sit in event.metadata
      // (the spam guard reads them the same way), so accept either place and fall back sensibly.
      const md = event?.metadata ?? {};
      const channel = ctx?.channelId ?? md.provider ?? md.originatingChannel ?? 'telegram';
      const replyTo = event?.replyToId ?? md.replyToId, messageId = event?.messageId ?? md.messageId;
      if (channel !== 'telegram' || !replyTo || !messageId) return null;
      event = { ...event, replyToId: String(replyTo), messageId: String(messageId), threadId: event.threadId ?? md.threadId, senderId: event.senderId ?? md.senderId };
      const account = ctx?.accountId ?? 'default', chat = chatOf(ctx?.conversationId ?? md.to ?? md.originatingTo ?? event.from);
      if (!chat) return null;
      const jobId = reminderFor(account, chat, event.threadId, event.replyToId);
      if (!jobId) return null;
      load().set(key(account, chat, event.messageId), jobId); save();
      if (event.sessionKey) awaiting.set(event.sessionKey, { jobId, account, chat, at: now() });
      const days = daysFromText(event.content);
      try {
        const out = await change(jobId, chat, { replyToId: event.messageId, days });
        if (out?.until) note({ at: now(), action: 'auto-hold', jobId, chatId: chat, messageId: String(event.messageId), senderId: String(event.senderId ?? ''), days, until: out.until });
        return out && { jobId, ...out };
      } catch (error) { log('reply-chain: reminder not updated: ' + String(error?.message ?? error).slice(0, 200)); return null; }
    },
    /** Alfred answered in that thread: his answer becomes the last action. */
    async onSent(event) {
      const wait = event?.sessionKey && awaiting.get(event.sessionKey);
      if (!wait || event.success !== true || !event.messageId) return null;
      if (now() - wait.at > ANSWER_WINDOW) { awaiting.delete(event.sessionKey); return null; }
      if (chatOf(event.to) !== wait.chat) return null;
      load().set(key(wait.account, wait.chat, event.messageId), wait.jobId); save();
      try { const out = await change(wait.jobId, wait.chat, { replyToId: event.messageId }); return out && { jobId: wait.jobId, ...out }; }
      catch (error) { log('reply-chain: reminder not updated: ' + String(error?.message ?? error).slice(0, 200)); return null; }
    },
  };
}
