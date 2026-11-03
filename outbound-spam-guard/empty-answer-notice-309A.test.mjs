// #309A regression: -1004383395852 topic 3268 msg 6182. Fio replied "@dro238" to an Alfred
// message; the model stayed silent and core posted its empty-answer notice instead.
// Run: node --test empty-answer-notice-309A.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { isEmptyAnswerNotice, recordInboundExplicitness, latestInboundUnaddressed } from "./rules.js";

const LEAKED = "⚠️ Agent couldn't generate a response. Please try again.\n<footer><a href=\"https://t.me/c/4383395852/3268/6170\">#305</a> Venta de casa con crédito privado</footer>";

test("309A: the exact leaked notice matches, with or without the bridge footer", () => {
  assert.equal(isEmptyAnswerNotice(LEAKED), true);
  assert.equal(isEmptyAnswerNotice("⚠️ Agent couldn't generate a response. Please try again."), true);
});

test("309A: the side-effects variant and real answers never match", () => {
  assert.equal(isEmptyAnswerNotice("⚠️ Agent couldn't generate a response. Note: some tool actions may have already been executed — please verify before retrying."), false);
  assert.equal(isEmptyAnswerNotice("Agent couldn't generate a response. Please try again. Here is the flyer anyway."), false);
  assert.equal(isEmptyAnswerNotice("Updated Story with your five lines."), false);
});

test("309A: blocks only after an unaddressed inbound in the same chat, fresh", () => {
  const now = 5_000_000;
  const chat = { channel: "telegram", conv: "-1004383395852" };
  recordInboundExplicitness({ ...chat, threadId: 3268, explicit: false }, now);
  assert.equal(latestInboundUnaddressed({ ...chat, threadId: "3268" }, now + 17_000), true, "numeric vs string topic id");
  assert.equal(latestInboundUnaddressed({ ...chat, threadId: null }, now + 17_000), true, "send side without topic id");
  assert.equal(latestInboundUnaddressed({ ...chat, threadId: "3268" }, now + 11 * 60_000), false, "stale state never blocks");
  recordInboundExplicitness({ ...chat, threadId: 3268, explicit: true }, now + 20_000);
  assert.equal(latestInboundUnaddressed({ ...chat, threadId: "3268" }, now + 21_000), false, "an explicit 'Alfred ...' still surfaces the error");
  assert.equal(latestInboundUnaddressed({ channel: "telegram", conv: "-1009999", threadId: "1" }, now), false, "unknown chat never blocks");
});
