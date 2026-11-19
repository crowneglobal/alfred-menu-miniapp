import { spawn } from "node:child_process";
import { reminderJobId, jobCreatedAt, withAge, findOriginMessage } from "./reminder-card.mjs";

// Loose group post block (DRO 2026-10-29, "Swipe Reply ALWAYS").
// Every Telegram group post must quote the message it answers. This runs at the last
// send step (message_sending), so it covers every path: normal replies, queued
// follow-ups, background-job reports (msg 1081) and `openclaw message send`.
// A post with no quote, or one that only "quotes" the forum topic itself, is cancelled
// and re-sent quoting the newest message from a person in that chat/topic (DRO
// 2026-10-29: re-send, don't drop). With no known anchor it stays blocked; either way
// the full text is logged so nothing is lost. The anchor is the message that started the turn when the send
// carries it (ctx.messageId); otherwise the newest human message, which can be newer than the one answered.
// Exempt: scheduled reminders/heartbeats (cron/heartbeat sessions) and the restart
// notice (fixed template ending in #Restart), which answer no message.
// #412A (DRO 2026-11-02, "repair the core reminders issue"): core hands this hook the
// TARGET chat's session key for a scheduled delivery (routeSessionKey), not the cron
// session, so the session-key exemption below missed every reminder and 44 of 275
// jobs were cancelled as "loose posts". The scheduler's own provenance
// (ctx.cronDelivery, set by core inside its send scope and never by a model or a
// payload) is now the primary proof that a send is a verified scheduled post.
// FAIL-OPEN on internal errors: a guard bug must never silence a real send.

// Matches "agent:main:cron:<id>" and the bare delivery key "cron:<id>:failure"
// (#298A: a vision-board reminder at 2026-10-29 16:00 was cancelled because the
// old pattern required a colon before "cron").
const AUTOMATION_KEY = /(^|:)(cron|heartbeat)(:|$)/i;
const RESTART_NOTICE = /#Restart\b/;
const BOT_USER_ID = "1675873115";
const OPENCLAW_BIN = "/opt/homebrew/bin/openclaw";

const topicKey = (chat, threadId) => `${chat}:${threadId ?? ""}`;
// Newest human message per chat/topic (and per sender), in memory; shared with reminder-origin.
const latestHuman = new Map();
export function noteHumanMessage(chat, threadId, senderId, messageId) {
  latestHuman.set(topicKey(chat, threadId), String(messageId));
  if (senderId) latestHuman.set(`${topicKey(chat, threadId)}:${senderId}`, String(messageId));
}
export function latestHumanMessage(chat, threadId, senderId) {
  const key = topicKey(chat, present(threadId) ? String(threadId) : null);
  return latestHuman.get(senderId ? `${key}:${senderId}` : key) ?? null;
}
export function groupChatId(to) {
  const s = String(to ?? "").replace(/^telegram:/i, "").replace(/^(group|supergroup|channel):/i, "");
  const id = s.split(":")[0];
  return /^-\d+$/.test(id) ? id : null;
}

function present(v) {
  return v != null && String(v).trim() !== "";
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Telegram General is topic 1; a scheduled delivery without a topic lands there.
function destination(channel, to, threadId) {
  const raw = String(to ?? "");
  const topic = /:topic:(\d+)$/.exec(raw);
  const chat = groupChatId(raw);
  if (!chat) return null;
  let thread = present(threadId) ? String(threadId) : topic ? topic[1] : "1";
  if (topic && thread !== topic[1]) return null;
  return `${String(channel ?? "")}:${chat}:${thread}`;
}

// A send the scheduler itself is delivering, to the job's own destination.
// Mirrors outbound-spam-guard/cron-provenance.js: only ctx.cronDelivery counts.
export function scheduledDelivery(event, ctx) {
  const p = ctx?.cronDelivery;
  if (!p || typeof p !== "object" || typeof p.agentId !== "string") return null;
  let jobId = null, agentText = false;
  if (p.kind === "cron-direct-v1") {
    if (!UUID.test(p.jobId ?? "")) return null;
    jobId = p.jobId; agentText = true; // the model's final text of an agent-turn job
  } else if (p.kind === "cron-completion-v1") {
    if (!["command", "script"].includes(p.payloadKind) || !UUID.test(p.jobId ?? "")) return null;
    jobId = p.jobId;
  } else if (p.kind === "cron-notification-v1") {
    if (p.notificationKind !== "failure-alert" || !UUID.test(p.jobId ?? "")) return null;
    jobId = p.jobId;
  } else if (p.kind === "cron-manual-v1") {
    if (p.scheduled !== true || typeof p.sourceSessionKey !== "string") return null;
    jobId = reminderJobId(p.sourceSessionKey);
  } else if (p.kind === "heartbeat-direct-v1") {
    if (typeof p.runSessionKey !== "string") return null;
  } else return null;
  const channel = ctx?.channelId ?? event?.metadata?.channel;
  const actual = destination(channel, event?.to ?? ctx?.conversationId, event?.threadId ?? event?.metadata?.threadId);
  const expected = destination(p.channel, p.to, p.threadId);
  if (!actual || !expected || actual !== expected) return null;
  return { kind: p.kind, jobId, agentText };
}

// An agent-turn job whose final text is the model talking about its own run
// ("I'll check…", "Unable to…", "the message tool returned suppressed") is not a
// reminder. It stays blocked and logged, so the reminder monitor keeps alerting on it.
const CRON_NARRATION = [
  /^\s*(?:i['’]ll|i will|let me|i['’]m going to|i am going to|i['’]ve|i have (?:attempted|checked|tried))\b/i,
  /^\s*(?:i (?:cannot|can['’]t|could not|couldn['’]t|was unable to|am unable to|['’]m unable to|don['’]t have|do not have|lack|need|checked|attempted|tried)|unable to|checking|continuing|trying)\b/i,
  /\b(?:cancelled_by_message_sending_hook|message[- ]sending hook|message tool|file tools|this run has no|this cron|the cron (?:job|task)|tool ?set|tool access|not available in my)\b/i,
];
export function cronNarration(content) {
  const text = String(content ?? "");
  return CRON_NARRATION.some((re) => re.test(text));
}

// DRO 2026-11-19 ("SO FIX THIS", scheduled posts shown as suppressed): a scheduled AI job often ends with its own
// lead-in ("I'll read the plan and produce the review.") followed by the real post. Cancelling the whole text lost
// the real post every run. Keep what comes after the last lead-in paragraph, and only when none of it is narration:
// a run that only narrated, or that reports it could not do the work, stays cancelled exactly as before.
const CRON_LEAD_IN = /^\s*(?:now,?\s+)?(?:i['’]ll|i will|let me|i['’]m going to|i am going to|checking|continuing|starting)\b/i;
export function scheduledPostAfterLeadIn(content) {
  const paragraphs = String(content ?? "").split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  let last = -1;
  paragraphs.forEach((p, i) => { if (CRON_LEAD_IN.test(p)) last = i; });
  if (last < 0) return null;
  const rest = paragraphs.slice(last + 1);
  if (!rest.length || rest.some((p) => cronNarration(p))) return null;
  const text = rest.join("\n\n");
  return text.length >= 20 ? text : null;
}

// Only these two scheduled reports use the report envelope.
const USAGE_REPORT_JOB = "67c693d1-9298-4203-8f76-1c5d7e392375";
const CLIENT_REPORT_JOB = "25136fc6-4f13-4211-b071-d7f801003179";
const USAGE_UNAVAILABLE = "Nightly usage report\nFio ChatGPT: Unavailable (Fio account not verified).\nOffice API today: Unavailable (Office API organization not verified).";
function extractScheduledReport(jobId, content) {
  if (jobId !== USAGE_REPORT_JOB && jobId !== CLIENT_REPORT_JOB) return undefined;
  const lines = content.trim().split(/\r?\n/);
  const start = lines.indexOf("BEGIN ALFRED REPORT");
  const end = lines.indexOf("END ALFRED REPORT");
  const wrapped = start !== -1 || end !== -1;
  if (wrapped && (start < 0 || end !== lines.length - 1 || end <= start ||
      lines.lastIndexOf("BEGIN ALFRED REPORT") !== start)) return null;
  // Blank lines inside the envelope are dropped: the report writer keeps adding one after the
  // begin marker and before the end marker, and every such report was discarded (2026-11-18).
  const report = (wrapped ? lines.slice(start + 1, end) : lines)
    .map((line) => line.trimEnd()).filter((line) => line.trim()).join("\n");
  if (!report || report.length > 600 || cronNarration(report)) return null;
  if (jobId === USAGE_REPORT_JOB) {
    // Account data is currently unverified. Accept only the exact status
    // report until the collector provides authenticated, account-bound data.
    const withoutPeriods = text => text.split("\n").map(line => line.trim().replace(/\.$/, "")).join("\n");
    return withoutPeriods(report) === withoutPeriods(USAGE_UNAVAILABLE) ? USAGE_UNAVAILABLE : null;
  }
  const [title, ...items] = report.split("\n");
  const isNumberedItem = (line, index) => {
    const prefix = `${index + 1}. `;
    const item = line.slice(prefix.length).trim();
    return line.startsWith(prefix) && item && !cronNarration(item);
  };
  return /^\*\*[^*\n]+\*\*$/.test(title) && items.length > 0 && items.every(isNumberedItem) ? report : null;
}

export function looseGroupPostVerdict(event, ctx, { isAutomationSession = () => false } = {}) {
  const channel = ctx?.channelId ?? event?.metadata?.channel;
  if (channel !== "telegram") return null;
  const chat = groupChatId(event?.to ?? ctx?.conversationId);
  if (!chat) return null; // DMs are not swipe-reply surfaces
  const replyToId = event?.replyToId;
  const threadId = event?.threadId ?? event?.metadata?.threadId;
  const quotesMessage = present(replyToId) && String(replyToId) !== String(threadId ?? "");
  if (quotesMessage) return null;
  const sessionKey = String(ctx?.sessionKey ?? "");
  if (sessionKey && (AUTOMATION_KEY.test(sessionKey) || isAutomationSession(sessionKey))) return null;
  if (RESTART_NOTICE.test(String(event?.content ?? ""))) return null;
  return { chat, threadId: present(threadId) ? String(threadId) : null, replyToId: present(replyToId) ? String(replyToId) : null };
}

// 446A (DRO 2026-11-03, #432A "standalone bcs right after the request"): a coding-bridge bug card is deliberately not a
// swipe-reply. The bridge lists each card in process while it sends it; only a post matching one of those cards (same
// chat, same topic, same first line) passes. A model or payload cannot add to that list.
const BRIDGE_STANDALONE = Symbol.for("alfred.coding-bridge.standalone-sends");
const firstLine = (text) => String(text ?? "").split("\n").map((l) => l.replace(/\s+/g, " ").trim()).find(Boolean) ?? "";
export function bridgeStandaloneCard(verdict, content) {
  const sends = globalThis[BRIDGE_STANDALONE];
  if (!(sends instanceof Set) || !sends.size) return false;
  const head = firstLine(content);
  if (!head) return false;
  for (const card of sends) {
    if (groupChatId(card?.chatId) !== verdict.chat) continue;
    if ((card.threadId ?? null) !== (verdict.threadId ?? null)) continue;
    if (firstLine(card.text) === head) return true;
  }
  return false;
}

/** The muted thread a Telegram send would land in: its reply target, or the comment that started the turn. */
export function mutedThreadOf(event, ctx, registry = globalThis[Symbol.for("alfred.telegram-mute")]) {
  if (!registry || (ctx?.channelId ?? event?.metadata?.channel) !== "telegram") return null;
  const chat = String(event?.to ?? ctx?.conversationId ?? "").replace(/^telegram:/i, "").replace(/^(group|supergroup|channel|user):/i, "").split(":")[0];
  if (!/^-\d+$/.test(chat)) return null;
  const accountId = String(ctx?.accountId ?? "default");
  for (const id of [event?.replyToId, ctx?.messageId]) {
    if (id == null || !/^\d+$/.test(String(id))) continue;
    if (registry.isMuted(accountId, chat, String(id))) return { chat, replyTo: String(id) };
  }
  return null;
}
export function registerLoosePostGuard(api, { log, isAutomationSession, resend = spawnResend, reminders, createdAt = jobCreatedAt, findOrigin = findOriginMessage, now = Date.now, networkRetry = null, unsolicitedLimit = null }) {
  // A reminder whose quoted re-send fails posts its own text once, unquoted, rather than being lost.
  const fallback = new Set();
  // #769A (DRO 2026-11-09, "you're posting this shit twice all the time"): an agent-turn reminder whose model sends
  // the text itself with the message tool (re-sent below as a quoted reply) and then also returns it as its final
  // text got posted twice: the quoted copy, then the scheduler's own delivery (Rocstars 11am goal driver, 3940 and
  // 3941). Once a run's tool send is re-posted, the scheduler's delivery of that job to that chat is dropped.
  const toolPosted = new Map();
  const TOOL_POST_TTL_MS = 15 * 60 * 1000;
  api.on("message_received", (event, ctx) => {
    try {
      if ((ctx?.channelId ?? event?.channel) !== "telegram") return;
      if (String(event?.senderId ?? "") !== BOT_USER_ID) unsolicitedLimit?.onReceived(event, ctx);
      const chat = groupChatId(ctx?.conversationId ?? event?.conversationId ?? event?.from);
      if (!chat || !present(event?.messageId) || String(event?.senderId ?? "") === BOT_USER_ID) return;
      noteHumanMessage(chat, present(event?.threadId) ? String(event.threadId) : null, present(event?.senderId) ? String(event.senderId) : null, event.messageId);
    } catch { /* tracking is best effort */ }
  });
  api.on("message_sending", (event, ctx) => {
    try {
      const originalContent = String(event?.content ?? "");
      let content = originalContent;
      if (fallback.delete(content)) return;
      // #1A (DRO 2026-11-15): an answer lost to a network drop is sent in place of core's "couldn't confirm" notice.
      const saved = networkRetry?.onSending(event, ctx);
      if (saved) return saved;
      // Mute reaction (DRO 2026-11-17, "how do we kill him midship to shut him up? … with a reaction"): a 🙊 on a thread
      // also stops a reply Alfred was still writing to it. The gateway keeps the muted threads (alfred-telegram-mute.mjs).
      const mutedBy = mutedThreadOf(event, ctx);
      if (mutedBy) {
        log({ event: "muted_thread_reply_cancelled", chat: mutedBy.chat, replyToId: mutedBy.replyTo, content: originalContent.slice(0, 300) });
        return { cancel: true, cancelReason: "muted_by_reaction" };
      }
      // DRO 2026-11-18: one unsolicited Alfred comment per thread; further posts started by comments that do not address
      // him are cancelled until he is named, one of his messages is swiped, or the thread has been quiet for six hours.
      const overLimit = unsolicitedLimit?.onSending(event, ctx);
      if (overLimit) return overLimit;
      const scheduled = scheduledDelivery(event, ctx);
      let validatedReport = false;
      if (scheduled?.agentText) {
        const report = extractScheduledReport(scheduled.jobId, content);
        if (report === null) {
          log({ event: "scheduled_report_rejected", jobId: scheduled.jobId });
          return { cancel: true, cancelReason: "scheduled_report_invalid" };
        }
        if (report !== undefined) {
          content = report;
          validatedReport = true;
        }
      }
      if (scheduled?.agentText && cronNarration(content)) {
        const kept = scheduledPostAfterLeadIn(content);
        if (kept) {
          log({ event: "cron_lead_in_trimmed", jobId: scheduled.jobId, dropped: content.length - kept.length, kept: kept.slice(0, 200) });
          content = kept;
        }
      }
      if (scheduled?.agentText && cronNarration(content)) {
        const chat = groupChatId(event?.to ?? ctx?.conversationId);
        const threadId = present(event?.threadId ?? event?.metadata?.threadId) ? String(event?.threadId ?? event?.metadata?.threadId) : null;
        log({ event: "loose_post_blocked", reason: "cron_narration", chat, threadId, jobId: scheduled.jobId, sessionKey: ctx?.sessionKey ?? null, content });
        return { cancel: true, cancelReason: "cron_narration" };
      }
      if (scheduled?.agentText) {
        const chat = groupChatId(event?.to ?? ctx?.conversationId);
        const key = `${scheduled.jobId}:${chat}`;
        const at = toolPosted.get(key);
        if (at != null && now() - at < TOOL_POST_TTL_MS) {
          toolPosted.delete(key);
          log({ event: "reminder_duplicate_dropped", jobId: scheduled.jobId, chat, sessionKey: ctx?.sessionKey ?? null, content });
          return { cancel: true, cancelReason: "reminder_already_posted" };
        }
      }
      if (validatedReport) return content === originalContent ? undefined : { content };
      const reminder = reminderPost(content, scheduled);
      if (reminder) return reminder;
      if (scheduled) return content === originalContent ? undefined : { content };
      const verdict = looseGroupPostVerdict(event, ctx, { isAutomationSession: (k) => isAutomationSession()(k) });
      if (!verdict) return;
      if (bridgeStandaloneCard(verdict, content)) { log({ event: "bridge_standalone_card_allowed", ...verdict }); return; }
      // DRO 2026-11-01: core's "couldn't produce or deliver a reply" arrives unquoted in groups. When the bridge proves the
      // answer was written into the owner's comment, the notice is false: drop it instead of re-sending it as a reply.
      const answered = globalThis[Symbol.for("alfred.coding-bridge.answered-run")];
      if (typeof answered === "function" && /couldn['’]t produce or deliver a reply/.test(content)) {
        return Promise.resolve(answered({ content, chatId: verdict.chat, accountId: String(ctx?.accountId ?? "default") }))
          .catch(() => false)
          .then(yes => {
            if (!yes) return requote(verdict);
            log({ event: "loose_post_false_notice_dropped", ...verdict, sessionKey: ctx?.sessionKey ?? null });
            return { cancel: true, cancelReason: "verified_in_place_answer" };
          });
      }
      return requote(verdict);
    } catch (e) {
      log({ event: "error", via: "loose_post_guard", error: String(e?.message || e) });
      return; // FAIL-OPEN
    }
    // A reminder carries its age and posts as a reply to the comment that asked for it (DRO 2026-11-01).
    function reminderPost(content, scheduled = null) {
      const jobId = scheduled?.jobId ?? reminderJobId(ctx?.sessionKey);
      const job = jobId ? reminders?.job(jobId) : null;
      if (!job || (ctx?.channelId ?? event?.metadata?.channel) !== "telegram") return null;
      const createdAtMs = createdAt(jobId);
      const aged = withAge(content, createdAtMs);
      const chat = groupChatId(event?.to ?? ctx?.conversationId);
      const threadId = present(event?.threadId ?? event?.metadata?.threadId) ? String(event?.threadId ?? event?.metadata?.threadId) : null;
      const quoted = present(event?.replyToId) && String(event.replyToId) !== String(threadId ?? "");
      if (!chat || quoted || !aged.trim()) return aged === content ? null : { content: aged };
      // #412A: the scheduler's own delivery carries the only provenance the send guards
      // accept; a cancel-and-resend through the CLI lost it and was blocked as
      // unsolicited (3 reminders on 2026-11-02 alone). This hook cannot set the quoted
      // message, so a verified scheduled reminder posts in place, aged, unquoted.
      if (scheduled) {
        log({ event: "reminder_posted_in_place", jobId, chat, threadId, kind: scheduled.kind });
        return aged === content ? null : { content: aged };
      }
      for (const [k, at] of toolPosted) if (now() - at >= TOOL_POST_TTL_MS) toolPosted.delete(k);
      toolPosted.set(`${jobId}:${chat}`, now());
      const accountId = ctx?.accountId ?? "default";
      const unquoted = () => { fallback.add(aged); resend({ accountId, chat, threadId, replyTo: null, content: aged }, log); };
      const post = (anchor) => anchor ? resend({ accountId, chat, threadId, replyTo: String(anchor), content: aged, onFail: unquoted }, log) : unquoted();
      if (job.originMessageId) post(job.originMessageId);
      else {
        log({ event: "reminder_origin_search", jobId, chat, threadId });
        findOrigin({ chat, threadId, createdAtMs, creatorId: job.creatorId })
          .then((found) => { if (found) reminders.link(jobId, found); log({ event: "reminder_origin_found", jobId, found: found ?? null }); post(found); })
          .catch((e) => { log({ event: "error", via: "reminder_origin_search", error: String(e?.message || e) }); unquoted(); });
      }
      log({ event: "reminder_requoted", jobId, chat, threadId, anchor: job.originMessageId ?? "searching" });
      return { cancel: true, cancelReason: "reminder_requoted" };
    }
    function requote(verdict) {
      const content = String(event?.content ?? "");
      // 2026-10-31 (chat -1001981593684): the answer to msg 9851 was re-anchored to the newer 9853 that arrived two
      // seconds earlier and never landed in its thread. The message that started this turn is the right anchor; the
      // newest human message in the chat/topic is only the fallback when the send carries no turn origin.
      const origin = present(ctx?.messageId) && /^\d+$/.test(String(ctx.messageId)) ? String(ctx.messageId) : null;
      const anchor = origin ?? latestHuman.get(topicKey(verdict.chat, verdict.threadId));
      const rescue = Boolean(anchor && content.trim());
      log({ event: rescue ? "loose_post_requoted" : "loose_post_blocked", ...verdict, anchor: anchor ?? null, sessionKey: ctx?.sessionKey ?? null, content });
      if (rescue) resend({ accountId: ctx?.accountId ?? "default", chat: verdict.chat, threadId: verdict.threadId, replyTo: anchor, content }, log);
      return { cancel: true, cancelReason: rescue ? "loose_group_post_requoted" : "loose_group_post" };
    }
  });
}

// Re-send through OpenClaw itself so formatting and the other send guards apply unchanged.
function spawnResend({ accountId, chat, threadId, replyTo, content, onFail }, log) {
  const args = ["message", "send", "--channel", "telegram", "--account", accountId, "--target", chat, "--message", content, "--json"];
  if (replyTo) args.push("--reply-to", replyTo);
  if (threadId) args.push("--thread-id", threadId);
  const child = spawn(OPENCLAW_BIN, args, { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  const failed = (why) => { log({ event: "loose_post_resend_failed", chat, threadId, replyTo, why }); onFail?.(); };
  child.on("error", (e) => failed(String(e?.message || e)));
  child.on("close", (code) => { if (code !== 0 || !/"messageId"/.test(out)) failed(out.match(/"reason":\s*"([^"]+)"/)?.[1] ?? `exit ${code}`); });
  child.unref();
}
