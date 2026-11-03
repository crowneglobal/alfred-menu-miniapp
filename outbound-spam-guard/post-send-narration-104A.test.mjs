// #104A regression: msg 33 in -1003975667535 topic 1. After message(action=send) into
// topic 23, the tool-less finalization posted "Posted inside “Swipe Reply Always.”".
// Run: node --test post-send-narration-104A.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { looksLikePostSendNarration, noteToolSend, recentToolSend } from "./rules.js";

test("104A: the exact leaked recaps match", () => {
  assert.equal(looksLikePostSendNarration("Posted inside “Swipe Reply Always.”"), true);
  assert.equal(looksLikePostSendNarration("Posted inside “Swipe Reply Always”, message 31."), true);
  assert.equal(looksLikePostSendNarration("Done. Sent it to the topic."), true);
  assert.equal(looksLikePostSendNarration("I've posted it in the topic."), true);
  assert.equal(looksLikePostSendNarration("Done."), true);
});

test("104A: real answers and bridge cards do not match", () => {
  assert.equal(looksLikePostSendNarration("Starting now 🎫 Alfred rules failure #Bug #103A"), false);
  assert.equal(looksLikePostSendNarration("The guard passed it because the owner window was open."), false);
  assert.equal(looksLikePostSendNarration("Sentence structure is fine, the bug is in the router."), false);
  assert.equal(looksLikePostSendNarration("Posted inside the topic. " + "x".repeat(200)), false);
});

test("104A: gate arms only for the same chat inside the window", () => {
  const now = 1_000_000;
  noteToolSend({ channel: "telegram", conv: "-1009000104001", threadId: "23" }, now);
  assert.ok(recentToolSend("telegram", "-1009000104001", now + 5_000));
  assert.equal(recentToolSend("telegram", "-1009000104002", now + 5_000), null);
  assert.equal(recentToolSend("telegram", "-1009000104001", now + 120_000), null);
});
