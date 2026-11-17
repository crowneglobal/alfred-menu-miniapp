// 2b/2c regression (DRO 2026-10-30): core failure notices become the owner-approved plain lines.
// Run: node --test failure-notice-copy.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { failureNoticeRewrite, isFailureOrEmptyNotice, NOTHING_TO_ADD_TEXT, MODEL_FAILED_TEXT, UPDATE_FAILED_TEXT } from "./rules.js";
const FOOT = '<footer><a href="https://t.me/c/4383395852/3268/6170">#305</a> Venta de casa</footer>';
test("model failures (6180, 6194, 1194) get the model-failed line, footer kept", () => {
  assert.equal(failureNoticeRewrite("⚠️ Agent run failed (model: openai/gpt-6-astra).\n" + FOOT), MODEL_FAILED_TEXT + "\n" + FOOT);
  assert.equal(failureNoticeRewrite("⚠️ OpenClaw couldn't produce or deliver a reply. Please try again. If this keeps happening, ask the operator to check the gateway logs. Reference: 17daa5cb-9c6d-4b69-8078-bb206ae32e77."), MODEL_FAILED_TEXT);
  assert.match(failureNoticeRewrite("⚠️ Agent couldn't generate a response. Note: some tool actions may have already been executed — please verify before retrying."), /^Your message was received, but my brain .* Some of the steps may already have run/);
});
test("empty answer gets the nothing-to-add line; update cause gets the update line", () => {
  assert.equal(failureNoticeRewrite("⚠️ Agent couldn't generate a response. Please try again."), NOTHING_TO_ADD_TEXT);
  assert.equal(failureNoticeRewrite("⚠️ OpenClaw couldn't produce or deliver a reply. agent.wait unavailable during gateway restart."), UPDATE_FAILED_TEXT);
});
test("real answers and quoted notices are never rewritten", () => {
  assert.equal(failureNoticeRewrite("Updated Story with your five lines."), null);
  assert.equal(failureNoticeRewrite("Here is why you saw “⚠️ Agent run failed (model: x)”: the model crashed."), null);
  assert.equal(failureNoticeRewrite("Agent couldn't generate a response. Please try again. Here is the flyer anyway."), null);
  assert.equal(isFailureOrEmptyNotice("⚠️ Agent run failed (model: openai/gpt-6-astra)."), true);
});
test("no-final-summary notice (2026-11-16) gets the nothing-to-add line; title and footer kept", () => {
  const N = "The tool run finished, but no final summary was produced. I did not repeat any completed actions.";
  assert.equal(failureNoticeRewrite(N), NOTHING_TO_ADD_TEXT);
  assert.equal(failureNoticeRewrite("Group Auto Pin Preview\n" + N + "\n" + FOOT), "Group Auto Pin Preview\n" + NOTHING_TO_ADD_TEXT + "\n" + FOOT);
  assert.equal(isFailureOrEmptyNotice(N), true);
  assert.equal(failureNoticeRewrite("You saw this: " + N + " Here is why."), null);
  assert.equal(failureNoticeRewrite("Line one\nLine two\n" + N), null);
});
