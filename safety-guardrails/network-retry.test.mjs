import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNetworkRetry, chatIdOf, lateLine } from "./network-retry.mjs";
import { registerLoosePostGuard } from "./loose-post-guard.mjs";

const tg = { channelId: "telegram", accountId: "default" };
const CHAT = "-1002321123861";
const ANSWER = "1. **Atriben** is an injectable veterinary corticosteroid.";
const NOTICE = "I couldn't confirm the reply reached Telegram. Check OpenClaw chat history for the answer before retrying the task.";
const NET = "HttpError: Network request for 'sendRichMessage' failed!";
const flush = () => new Promise((r) => setImmediate(r));

function setup(results = [true]) {
  const sent = [], logs = [];
  let t = 1_000_000;
  const file = join(mkdtempSync(join(tmpdir(), "netretry-")), "q.json");
  const retry = createNetworkRetry({ log: (e) => logs.push(e), now: () => t, file, timers: false,
    send: async (m) => { sent.push(m); return { ok: results.length > 1 ? results.shift() : results[0], why: "network" }; } });
  return { retry, sent, logs, file, advance: (ms) => { t += ms; } };
}
function failAnswer(retry) {
  retry.onSending({ to: CHAT, content: ANSWER, replyToId: 309 }, tg);
  retry.onSent({ to: CHAT, content: ANSWER, success: false, error: NET }, tg);
}

test("2:28pm case: the stock notice is cancelled and the saved answer is sent as the quoted reply", async () => {
  const { retry, sent, file } = setup([true]);
  failAnswer(retry);
  assert.equal(retry.pending().length, 1);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).length, 1, "saved to disk so a reload keeps it");
  const verdict = retry.onSending({ to: CHAT, content: NOTICE }, { ...tg, messageId: "309" });
  assert.deepEqual(verdict, { cancel: true, cancelReason: "network_retry" });
  await flush();
  assert.deepEqual(sent, [{ accountId: "default", chat: CHAT, threadId: null, replyTo: "309", content: ANSWER }]);
  assert.equal(retry.pending().length, 0);
});

test("still offline: retried on each tick until it lands, and the late answer says why", async () => {
  const { retry, sent, advance } = setup([false, false, true]);
  failAnswer(retry);
  retry.onSending({ to: CHAT, content: NOTICE }, { ...tg, messageId: "309" });
  await flush();
  assert.equal(retry.pending().length, 1);
  advance(30_000); await retry.tick();
  assert.equal(retry.pending().length, 1);
  advance(90_000); await retry.tick();
  assert.equal(retry.pending().length, 0);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].content, `${lateLine(120_000)}\n\n${ANSWER}`);
  assert.match(sent[2].content, /^Network dropped for a moment, so this answer is 2 min late\./);
  assert.equal(sent[2].replyTo, "309");
});

test("a send Telegram rejected is not retried, and the notice is left alone", () => {
  const { retry } = setup();
  retry.onSending({ to: CHAT, content: ANSWER, replyToId: 309 }, tg);
  retry.onSent({ to: CHAT, content: ANSWER, success: false, error: "400: Bad Request: chat not found" }, tg);
  assert.equal(retry.pending().length, 0);
  assert.equal(retry.onSending({ to: CHAT, content: NOTICE }, tg), undefined);
});

test("a later success of the same text clears the saved copy; other chats and channels are untouched", () => {
  const { retry } = setup();
  failAnswer(retry);
  retry.onSent({ to: "-100999", content: ANSWER, success: true }, tg);
  assert.equal(retry.pending().length, 1);
  retry.onSent({ to: `telegram:${CHAT}`, content: ANSWER, success: true }, tg);
  assert.equal(retry.pending().length, 0);
  assert.equal(retry.onSending({ to: CHAT, content: NOTICE }, { channelId: "discord" }), undefined);
});

test("a failed answer is saved once and dropped after six hours", async () => {
  const { retry, sent, logs, advance } = setup([false]);
  failAnswer(retry);
  retry.onSent({ to: CHAT, content: ANSWER, success: false, error: NET }, tg);
  assert.equal(retry.pending().length, 1);
  advance(6 * 60 * 60 * 1000 + 1); await retry.tick();
  assert.equal(retry.pending().length, 0);
  assert.equal(sent.length, 0);
  assert.ok(logs.some((l) => l.event === "network_retry_gave_up" && l.content === ANSWER), "the text is logged, never lost");
});

test("topic and DM routes are kept", async () => {
  const { retry, sent } = setup([true]);
  retry.onSending({ to: "telegram:-1004342097833", threadId: 418, replyToId: 1078, content: "A" }, tg);
  retry.onSent({ to: "-1004342097833", content: "<b>A</b>", success: false, error: NET }, tg);
  retry.onSending({ to: "-1004342097833", threadId: 418, content: NOTICE }, tg);
  await flush();
  assert.deepEqual(sent[0], { accountId: "default", chat: "-1004342097833", threadId: "418", replyTo: "1078", content: "A" });
  assert.equal(chatIdOf("1078092674"), "1078092674");
  assert.equal(chatIdOf("telegram:group:-1001:topic:5"), "-1001");
});

test("wired into the send guard: the notice never reaches the re-quote path", async () => {
  const { retry, sent } = setup([true]);
  const handlers = {}, resent = [];
  registerLoosePostGuard({ on: (name, fn) => { handlers[name] = fn; } },
    { log: () => {}, isAutomationSession: () => () => false, resend: (m) => resent.push(m), reminders: null, networkRetry: retry });
  assert.equal(await handlers.message_sending({ to: CHAT, content: ANSWER, replyToId: 309 }, tg), undefined);
  retry.onSent({ to: CHAT, content: ANSWER, success: false, error: NET }, tg);
  const verdict = await handlers.message_sending({ to: CHAT, content: NOTICE }, { ...tg, messageId: "309" });
  await flush();
  assert.equal(verdict.cancelReason, "network_retry");
  assert.equal(resent.length, 0);
  assert.equal(sent[0].content, ANSWER);
});
