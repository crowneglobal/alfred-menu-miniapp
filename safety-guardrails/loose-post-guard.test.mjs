import test from "node:test";
import assert from "node:assert/strict";
import { looseGroupPostVerdict, registerLoosePostGuard } from "./loose-post-guard.mjs";

const tg = { channelId: "telegram" };
const topic = { to: "-1004342097833", threadId: 418 };

test("msg 1081: background report with only the topic is blocked", () => {
  const ctx = { ...tg, sessionKey: "agent:main:telegram:group:-1004342097833:topic:418" };
  assert.ok(looseGroupPostVerdict({ ...topic, content: "The reader repair passed 70 tests" }, ctx));
  assert.ok(looseGroupPostVerdict({ ...topic, replyToId: 418, content: "x" }, ctx), "quoting the topic root is still loose");
});

test("a reply that quotes the message it answers is allowed", () => {
  assert.equal(looseGroupPostVerdict({ ...topic, replyToId: 1078, content: "x" }, tg), null);
  assert.equal(looseGroupPostVerdict({ to: "telegram:-1001882193836", replyToId: "185", content: "x" }, tg), null);
});

test("CLI post without --reply-to is blocked", () => {
  assert.ok(looseGroupPostVerdict({ to: "telegram:-1004342097833:418", content: "Restart landed (Y21)" }, tg));
});

test("reminders, heartbeats and the restart notice keep posting", () => {
  assert.equal(looseGroupPostVerdict({ ...topic, content: "Reminder: call Sami" }, { ...tg, sessionKey: "agent:main:cron:abc123" }), null);
  assert.equal(looseGroupPostVerdict({ ...topic, content: "x" }, { ...tg, sessionKey: "agent:main:heartbeat" }), null);
  // #298A: cron delivery keys start with "cron:" (no leading colon).
  assert.equal(looseGroupPostVerdict({ to: "-1003709395725", threadId: "1", content: "" },
    { ...tg, sessionKey: "cron:3e14b0b2-386e-4eb7-8d99-ccdbb429c98d:failure" }), null);
  assert.ok(looseGroupPostVerdict({ ...topic, content: "x" }, { ...tg, sessionKey: "agent:main:telegram:group:-1004342097833:topic:418:cronjob" }),
    "a word merely containing cron is not automation");
  assert.equal(looseGroupPostVerdict({ ...topic, content: "x" }, { ...tg, sessionKey: "s1" }, { isAutomationSession: (k) => k === "s1" }), null);
  assert.equal(looseGroupPostVerdict({ to: "-1004342097833", content: "#1 :: fix\n----\n<b>#Restart</b>" }, tg), null);
});

test("DMs and other channels are untouched", () => {
  assert.equal(looseGroupPostVerdict({ to: "1078092674", content: "x" }, tg), null);
  assert.equal(looseGroupPostVerdict({ ...topic, content: "x" }, { channelId: "discord" }), null);
});

function hooks(opts = {}) {
  const on = {}; const logs = []; const sent = [];
  registerLoosePostGuard({ on: (n, h) => { on[n] = h; } }, { log: (e) => logs.push(e), isAutomationSession: () => () => false, resend: (r) => sent.push(r), ...opts });
  return { on, logs, sent };
}

test("loose post is re-sent quoting the newest human message in that topic", () => {
  const { on, logs, sent } = hooks();
  on.message_received({ messageId: "1078", senderId: "1078092674", threadId: 418 }, { ...tg, conversationId: "-1004342097833" });
  on.message_received({ messageId: "1079", senderId: "1675873115", threadId: 418 }, { ...tg, conversationId: "-1004342097833" });
  assert.deepEqual(on.message_sending({ ...topic, content: "full answer" }, tg), { cancel: true, cancelReason: "loose_group_post_requoted" });
  assert.equal(sent.length, 1);
  assert.deepEqual({ ...sent[0], onFail: undefined }, { accountId: "default", chat: "-1004342097833", threadId: "418", replyTo: "1078", content: "full answer", onFail: undefined });
  assert.equal(logs[0].event, "loose_post_requoted");
});

test("the answer quotes the message that started its turn, not a newer one (chat -1001981593684 msgs 9851/9853)", () => {
  const { on, sent } = hooks();
  on.message_received({ messageId: "1078", senderId: "1078092674", threadId: 418 }, { ...tg, conversationId: "-1004342097833" });
  on.message_received({ messageId: "1080", senderId: "1078092674", threadId: 418 }, { ...tg, conversationId: "-1004342097833" });
  on.message_sending({ ...topic, content: "full answer" }, { ...tg, messageId: "1078" });
  assert.equal(sent[0].replyTo, "1078");
});

test("with no known anchor the post stays blocked and is logged in full", () => {
  const { on, logs, sent } = hooks();
  on.message_received({ messageId: "5", senderId: "1078092674", threadId: 7 }, { ...tg, conversationId: "-1004342097833" });
  assert.deepEqual(on.message_sending({ to: "-1009990000001", threadId: 3, content: "full answer" }, tg), { cancel: true, cancelReason: "loose_group_post" });
  assert.equal(sent.length, 0);
  assert.equal(logs[0].content, "full answer");
  assert.equal(on.message_sending({ ...topic, replyToId: 1078, content: "ok" }, tg), undefined);
});

test("guard fails open", () => {
  const { on } = hooks({ isAutomationSession: () => { throw new Error("boom"); } });
  assert.equal(on.message_sending({ ...topic, content: "x" }, { ...tg, sessionKey: "agent:main:telegram:group:-1" }), undefined);
});

const JOB = "868604fc-97c2-4534-9f10-7af0e3fd0dd2";
const created = Date.now() - 54 * 86_400_000 - 3600_000;
function reminderHooks(job, found = null) {
  const links = [];
  const reminders = { job: (id) => (id === JOB ? job : null), link: (id, m) => links.push([id, m]) };
  return { ...hooks({ reminders, createdAt: () => created, findOrigin: async () => found }), links };
}
const fire = { ...tg, sessionKey: `agent:main:cron:${JOB}` };

test("a reminder shows its age and posts as a reply to the comment that created it", () => {
  const { on, sent } = reminderHooks({ chatId: "-1001372947847", originMessageId: "10854" });
  assert.deepEqual(on.message_sending({ to: "-1001372947847", content: "Check in on the 2027 trip\nℹ️ card" }, fire), { cancel: true, cancelReason: "reminder_requoted" });
  assert.equal(sent[0].replyTo, "10854");
  assert.equal(sent[0].content, "Check in on the 2027 trip (54d)\nℹ️ card");
});

test("an old reminder finds its comment on first fire, saves it, then quotes it", async () => {
  const { on, sent, links } = reminderHooks({ chatId: "-1001372947847" }, "10854");
  on.message_sending({ to: "-1001372947847", content: "Trip check in" }, fire);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(links, [[JOB, "10854"]]);
  assert.equal(sent[0].replyTo, "10854");
});

test("if the quoted reminder can't be sent, it posts once without a quote instead of being lost", () => {
  const { on, sent } = reminderHooks({ chatId: "-1001372947847", originMessageId: "10854" });
  on.message_sending({ to: "-1001372947847", content: "Trip check in" }, fire);
  sent[0].onFail();
  assert.equal(sent[1].replyTo, null);
  assert.equal(on.message_sending({ to: "-1001372947847", content: "Trip check in (54d)" }, tg), undefined, "the fallback passes once");
  assert.equal(on.message_sending({ to: "-1001372947847", content: "Trip check in (54d)" }, tg).cancel, true, "only once");
});

test("a reminder in a private chat just gets its age; failure alerts and unknown jobs are untouched", () => {
  const { on, sent } = reminderHooks({ chatId: "1078092674" });
  assert.deepEqual(on.message_sending({ to: "1078092674", content: "Weigh in" }, fire), { content: "Weigh in (54d)" });
  assert.equal(on.message_sending({ to: "-1001372947847", content: "x" }, { ...tg, sessionKey: `cron:${JOB}:failure` }), undefined);
  assert.equal(on.message_sending({ to: "-1001372947847", content: "x" }, { ...tg, sessionKey: "agent:main:cron:aaaaaaaa-0000-0000-0000-000000000000" }), undefined);
  assert.equal(sent.length, 0);
});

// ---- #412A: verified scheduled posts land in their own chat ----
import { scheduledDelivery, cronNarration } from "./loose-post-guard.mjs";
const JOB2 = "3156ab0c-8354-43ef-9d1f-9c165d9f07f4";
const script = { kind: "cron-completion-v1", payloadKind: "script", jobId: JOB2, agentId: "main", channel: "telegram", to: "-1002201257173", threadId: 1, accountId: "default" };
const routed = { ...tg, sessionKey: "agent:main:telegram:group:-1002201257173", conversationId: "-1002201257173" };

test("#412A: a script reminder delivered by the scheduler to its own chat is not a loose post", () => {
  assert.ok(scheduledDelivery({ to: "-1002201257173", threadId: "1" }, { ...routed, cronDelivery: script }));
  const { on, logs, sent } = hooks();
  assert.equal(on.message_sending({ to: "-1002201257173", threadId: "1", content: "Good morning! Click on your physical activities once Complete." }, { ...routed, cronDelivery: script }), undefined);
  assert.equal(on.message_sending({ to: "-1003709395725", content: "" }, { ...tg, sessionKey: "agent:main:telegram:group:-1003709395725:topic:1", cronDelivery: { ...script, to: "-1003709395725", threadId: undefined } }), undefined, "a media-only vision board with empty text");
  assert.equal(logs.length, 0); assert.equal(sent.length, 0);
});

test("#412A: without the scheduler's provenance the same send is still judged loose", () => {
  const { on } = hooks();
  assert.deepEqual(on.message_sending({ to: "-1002201257173", threadId: "1", content: "Good morning!" }, routed), { cancel: true, cancelReason: "loose_group_post" });
});

test("#412A: provenance only counts for the job's own destination and real kinds", () => {
  assert.equal(scheduledDelivery({ to: "-1009999999999", threadId: "1" }, { ...routed, cronDelivery: script }), null, "another chat");
  assert.equal(scheduledDelivery({ to: "-1002201257173", threadId: "77" }, { ...routed, cronDelivery: script }), null, "another topic");
  assert.equal(scheduledDelivery({ to: "-1002201257173", threadId: "1" }, { ...routed, cronDelivery: { ...script, kind: "made-up" } }), null);
  assert.equal(scheduledDelivery({ to: "-1002201257173", threadId: "1" }, { ...routed, cronDelivery: { ...script, jobId: "nope" } }), null);
  assert.equal(scheduledDelivery({ to: "-1002201257173", threadId: "1" }, { ...routed, cronDelivery: { ...script, kind: "cron-manual-v1", scheduled: false, sourceSessionKey: `agent:main:cron:${JOB2}:run:x` } }), null);
  assert.equal(scheduledDelivery({ to: "-1002201257173", threadId: "1" }, { ...routed, cronDelivery: { ...script, kind: "cron-manual-v1", scheduled: true, sourceSessionKey: `agent:main:cron:${JOB2}:run:x` } })?.jobId, JOB2);
  assert.ok(scheduledDelivery({ to: "telegram:-1003547617051:topic:522", threadId: "522" }, { ...tg, cronDelivery: { kind: "cron-direct-v1", jobId: JOB2, agentId: "main", runSessionKey: `agent:main:cron:${JOB2}:run:${JOB2}`, channel: "telegram", to: "telegram:-1003547617051:topic:522", threadId: 522 } }));
});

test("#412A: an agent-turn job's narration about its own run stays blocked and logged", () => {
  const agent = { kind: "cron-direct-v1", jobId: JOB2, agentId: "main", channel: "telegram", to: "-1002683764338" };
  const ctx = { ...tg, sessionKey: "agent:main:telegram:group:-1002683764338", cronDelivery: agent };
  const { on, logs, sent } = hooks();
  assert.deepEqual(on.message_sending({ to: "-1002683764338", content: "Mood Radar was not posted: the message-sending hook cancelled the send." }, ctx), { cancel: true, cancelReason: "cron_narration" });
  assert.equal(logs[0].event, "loose_post_blocked"); assert.equal(logs[0].reason, "cron_narration"); assert.equal(logs[0].jobId, JOB2);
  assert.equal(on.message_sending({ to: "-1002683764338", content: "**Cyber Claim**\n1. Locate the claim file and confirm the exact amount." }, ctx), undefined);
  assert.equal(sent.length, 0);
});

test("#412A: narration screen is precise", () => {
  for (const t of ["I'll check Fio's ChatGPT usage and report.", "Unable to proceed with concrete work.", "I cannot complete this task because I lack email access tools.", "Checking all sessions for unauthorized model pins...", "Couldn’t create the rating: this run has no file tools."]) assert.ok(cronNarration(t), t);
  for (const t of ["Reminder: call Sami about the invoice", "🛎️ Monthly 10-min/day check-in, @dro238", "Good morning! Click on your physical activities once Complete.", "Insurance renews Friday. Pay it before noon.", "**Cashflow Review**\n1. 30 days: Initiate Mini rental or sale", ""]) assert.ok(!cronNarration(t), t);
});

test("scoped scheduled report strips progress and rejects unverified account data", () => {
  const { on, sent } = hooks();
  const target = { to: "-1003547617051", threadId: 3311 };
  const proof = { kind: "cron-direct-v1", jobId: "67c693d1-9298-4203-8f76-1c5d7e392375",
    agentId: "main", channel: "telegram", ...target };
  const ctx = { ...tg, cronDelivery: proof };
  const report = "Nightly usage report\nFio ChatGPT: Unavailable (Fio account not verified).\nOffice API today: Unavailable (Office API organization not verified).";
  const envelope = value => `I'll check now.\n\nBEGIN ALFRED REPORT\n${value}\nEND ALFRED REPORT`;
  assert.deepEqual(on.message_sending({ ...target, content: envelope(report) }, ctx), { content: report });
  assert.deepEqual(on.message_sending({ ...target, content: envelope(report.replaceAll(").", ")")) }, ctx), { content: report });
  assert.equal(on.message_sending({ ...target, content: report }, ctx), undefined);
  for (const content of [envelope(report) + "\nextra", envelope(report.replace("Unavailable (Fio account not verified).", "70% used")), envelope(envelope(report)), "I'll check now."]) {
    assert.deepEqual(on.message_sending({ ...target, content }, ctx), { cancel: true, cancelReason: "scheduled_report_invalid" });
  }
  assert.notDeepEqual(on.message_sending({ ...target, threadId: 7, content: envelope(report) }, ctx), { content: report });
  assert.equal(sent.length, 0);
});

test("client research requires one bounded report with sequential lines", () => {
  const { on } = hooks();
  const target = { to: "-1004478984902" };
  const ctx = { ...tg, cronDelivery: { kind: "cron-direct-v1",
    jobId: "25136fc6-4f13-4211-b071-d7f801003179", agentId: "main", channel: "telegram", ...target } };
  const report = "**Importers**\n1. Verify the chamber directory.\n2. Draft one outreach angle.";
  const content = `I'll check.\nBEGIN ALFRED REPORT\n${report}\nEND ALFRED REPORT`;
  assert.deepEqual(on.message_sending({ ...target, content }, ctx), { content: report });
  assert.equal(on.message_sending({ ...target, content: report }, ctx), undefined);
  assert.equal(on.message_sending({ ...target, content: content.replace("2. ", "3. ") }, ctx).cancelReason, "scheduled_report_invalid");
  assert.equal(on.message_sending({ ...target, content: report + "\n3. I will research another lead." }, ctx).cancelReason, "scheduled_report_invalid");
});

test("a validated client report keeps its exact title even with a reminder origin", () => {
  const jobId = "25136fc6-4f13-4211-b071-d7f801003179";
  const to = "-1004478984902";
  const ctx = { ...tg, cronDelivery: { kind: "cron-direct-v1", jobId, agentId: "main", channel: "telegram", to } };
  const { on } = hooks({ reminders: { job: () => ({ chatId: to }) }, createdAt: () => 1 });
  const report = "**Importers**\n1. Verify the chamber directory.";
  assert.deepEqual(on.message_sending({ to, content: `BEGIN ALFRED REPORT\n${report}\nEND ALFRED REPORT` }, ctx), { content: report });
  // 2026-11-18: blank lines the writer puts inside the envelope must not discard the report.
  assert.deepEqual(on.message_sending({ to, content: `I'll research.\n\nBEGIN ALFRED REPORT\n\n${report}\n\nEND ALFRED REPORT` }, ctx), { content: report });
  assert.equal(on.message_sending({ to, content: report }, ctx), undefined);
});

test("#412A: a registered reminder delivered by the scheduler posts in place with its age, no re-send", () => {
  const { on, sent, logs } = reminderHooks({ chatId: "-1001372947847", originMessageId: "10854" });
  const ctx = { ...tg, sessionKey: "agent:main:telegram:group:-1001372947847", cronDelivery: { kind: "cron-completion-v1", payloadKind: "script", jobId: JOB, agentId: "main", channel: "telegram", to: "-1001372947847" } };
  assert.deepEqual(on.message_sending({ to: "-1001372947847", content: "Check in on the 2027 trip\nℹ️ card" }, ctx), { content: "Check in on the 2027 trip (54d)\nℹ️ card" });
  assert.equal(sent.length, 0);
  assert.equal(logs[0].event, "reminder_posted_in_place");
});

const BRIDGE_SENDS = Symbol.for("alfred.coding-bridge.standalone-sends");
function bridgeGuard() {
  const handlers = {}, resent = [];
  registerLoosePostGuard({ on: (name, fn) => { handlers[name] = fn; } }, { log: () => {}, isAutomationSession: () => () => false, resend: (r) => resent.push(r), reminders: null });
  const send = (content, threadId = "6034") => handlers.message_sending({ to: "-1001754361256", threadId, content },
    { channelId: "telegram", sessionKey: "agent:main:telegram:group:-1001754361256:topic:6034", messageId: "6222" });
  return { send, resent };
}

test("446A: the bridge's own standalone bug card is not cancelled as a loose post", () => {
  const { send, resent } = bridgeGuard();
  globalThis[BRIDGE_SENDS] = new Set([{ chatId: "-1001754361256", threadId: "6034", text: "🔵 #B27 Have adjust workflow bit\n2. Starting now · 2s\n\n1. DRO: Forge" }]);
  try {
    // The format fixer may already have squashed blank lines; the first line still matches.
    assert.equal(send("🔵 #B27 Have adjust workflow bit\n2. Starting now · 2s\n1. DRO: Forge"), undefined);
    assert.equal(resent.length, 0);
  } finally { delete globalThis[BRIDGE_SENDS]; }
});

test("446A: an unlisted unquoted post, or a listed card's text in another topic, is still requoted", () => {
  const { send, resent } = bridgeGuard();
  globalThis[BRIDGE_SENDS] = new Set([{ chatId: "-1001754361256", threadId: "6034", text: "🔵 #B27 Have adjust workflow bit" }]);
  try {
    assert.equal(send("I'll check the logs now.")?.cancel, true);
    assert.equal(send("🔵 #B27 Have adjust workflow bit", "6028")?.cancel, true);
    assert.equal(resent.length, 2);
  } finally { delete globalThis[BRIDGE_SENDS]; }
});

// ---- #769A: a goal-driver run that sends its text itself is not posted again by the scheduler ----
test("#769A: once a run's own send is re-posted, the scheduler's copy of that job is dropped", () => {
  let t = 1_000_000;
  const links = [];
  const reminders = { job: (id) => (id === JOB ? { chatId: "-1003709395725", originMessageId: "2505" } : null), link: (id, m) => links.push([id, m]) };
  const { on, sent, logs } = hooks({ reminders, createdAt: () => created, now: () => t });
  const run = { ...tg, sessionKey: `agent:main:cron:${JOB}:run:a962773e-9152-4dc7-8125-024ac790f3f5` };
  assert.equal(on.message_sending({ to: "-1003709395725", threadId: "1", content: "**Crypto Ads & Marketing**\n1. Post a live ad" }, run).cancelReason, "reminder_requoted");
  assert.equal(sent.length, 1);
  const direct = { kind: "cron-direct-v1", jobId: JOB, agentId: "main", channel: "telegram", to: "-1003709395725", threadId: 1 };
  const scheduler = { ...tg, sessionKey: "agent:main:telegram:group:-1003709395725:topic:1", cronDelivery: direct };
  t += 3000;
  assert.deepEqual(on.message_sending({ to: "-1003709395725", threadId: "1", content: "**Crypto Ads & Marketing**\n1. Post a live ad" }, scheduler), { cancel: true, cancelReason: "reminder_already_posted" });
  assert.equal(logs.at(-1).event, "reminder_duplicate_dropped");
  // The next day's run, with no tool send of its own, posts normally.
  t += 86_400_000;
  assert.notEqual(on.message_sending({ to: "-1003709395725", threadId: "1", content: "**Cyber Claim**" }, scheduler)?.cancel, true);
});

test("#769A: a scheduler post with no earlier tool send from its run is untouched, and old tool sends expire", () => {
  let t = 1_000_000;
  const reminders = { job: (id) => (id === JOB ? { chatId: "-1003709395725", originMessageId: "2505" } : null), link: () => {} };
  const { on } = hooks({ reminders, createdAt: () => created, now: () => t });
  const direct = { kind: "cron-direct-v1", jobId: JOB, agentId: "main", channel: "telegram", to: "-1003709395725", threadId: 1 };
  const scheduler = { ...tg, sessionKey: "agent:main:telegram:group:-1003709395725:topic:1", cronDelivery: direct };
  assert.notEqual(on.message_sending({ to: "-1003709395725", threadId: "1", content: "Goal" }, scheduler)?.cancel, true);
  on.message_sending({ to: "-1003709395725", threadId: "1", content: "Goal" }, { ...tg, sessionKey: `agent:main:cron:${JOB}` });
  t += 16 * 60 * 1000;
  assert.notEqual(on.message_sending({ to: "-1003709395725", threadId: "1", content: "Goal" }, scheduler)?.cancel, true);
});

test('mute reaction: a reply into a silenced thread is recognised; other chats, DMs and channels are not', async () => {
  const { mutedThreadOf } = await import('./loose-post-guard.mjs');
  const registry = { isMuted: (account, chat, id) => account === 'default' && chat === '-100999' && id === '77' };
  const ctx = { channelId: 'telegram', accountId: 'default' };
  assert.deepEqual(mutedThreadOf({ to: 'telegram:-100999', replyToId: '77' }, ctx, registry), { chat: '-100999', replyTo: '77' });
  assert.deepEqual(mutedThreadOf({ to: '-100999:topic:5' }, { ...ctx, messageId: '77' }, registry), { chat: '-100999', replyTo: '77' });
  assert.equal(mutedThreadOf({ to: 'telegram:-100999', replyToId: '78' }, ctx, registry), null);
  assert.equal(mutedThreadOf({ to: 'telegram:-100111', replyToId: '77' }, ctx, registry), null);
  assert.equal(mutedThreadOf({ to: 'telegram:1078092674', replyToId: '77' }, ctx, registry), null);
  assert.equal(mutedThreadOf({ to: 'telegram:-100999', replyToId: '77' }, { channelId: 'whatsapp' }, registry), null);
  assert.equal(mutedThreadOf({ to: 'telegram:-100999', replyToId: '77' }, ctx, undefined), null);
});

// DRO 2026-11-19: a scheduled AI post that opens with the model's own lead-in keeps its real content.
import { scheduledPostAfterLeadIn } from "./loose-post-guard.mjs";
test("scheduled post: the lead-in is dropped, the real post is kept; narration-only and could-not runs stay cancelled", () => {
  const review = "**Cashflow Review**\n\n1. 30 days: activate Mini rental or sale.\n2. 60 days: launch the ads service.";
  assert.equal(scheduledPostAfterLeadIn("I'll read the current planning source and produce the review.\n\n" + review), review);
  assert.equal(scheduledPostAfterLeadIn("I'll calculate the days and check the topic history.\n\nDays from 2026-06-25 to 2026-11-18: 146 days\n\nNow let me check the recent topic history to see what's already been done.\n\n**146 días desde que se presentó la demanda.**"),
    "**146 días desde que se presentó la demanda.**");
  assert.equal(scheduledPostAfterLeadIn("I'll check the browser and fetch the flight data.\n\n1. Costa Rica results unavailable.\n2. Panama results unavailable."), "1. Costa Rica results unavailable.\n2. Panama results unavailable.");
  // Only narration: nothing to keep.
  assert.equal(scheduledPostAfterLeadIn("I'll start the Plaid work. Let me check the project.\n\nLet me check the repository directly:\n\nLet me check the repository state directly. I'll use the Node.js environment"), null);
  // A run reporting it could not do the work is never posted.
  assert.equal(scheduledPostAfterLeadIn("I cannot complete this task due to execution environment limitations. The job requires:\n\n1. Local HTTP API calls"), null);
  assert.equal(scheduledPostAfterLeadIn("Let me try that.\n\nI was unable to reach the site, so there is nothing to report."), null);
  assert.equal(scheduledPostAfterLeadIn("Let me post it.\n\nThe message tool returned suppressed."), null);
  // Ordinary reminders are untouched.
  assert.equal(scheduledPostAfterLeadIn("Reminder: call Sami about the invoice"), null);
});

test("scheduled post through the real hook: lead-in trimmed and delivered, narration-only still cancelled", () => {
  const agent = { kind: "cron-direct-v1", jobId: JOB2, agentId: "main", channel: "telegram", to: "-1002683764338" };
  const ctx = { ...tg, sessionKey: "agent:main:telegram:group:-1002683764338", cronDelivery: agent };
  const { on, logs } = hooks();
  const out = on.message_sending({ to: "-1002683764338", content: "I'll read the current planning source and produce the review.\n\n**Cashflow Review**\n\n1. 30 days: activate Mini rental or sale." }, ctx);
  assert.deepEqual(out, { content: "**Cashflow Review**\n\n1. 30 days: activate Mini rental or sale." });
  assert.equal(logs.find((l) => l.event === "cron_lead_in_trimmed")?.jobId, JOB2);
  assert.deepEqual(on.message_sending({ to: "-1002683764338", content: "I'll start the work.\n\nLet me check the repository directly:" }, ctx), { cancel: true, cancelReason: "cron_narration" });
});
