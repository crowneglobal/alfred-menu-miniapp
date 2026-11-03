// Ledger leak-safety (Sami msg 2332): the commitment-ledger resend path calls
// decide() with enforceHoldNarration:true. That path re-delivers end-of-turn text
// through the gated send, so it must HARD-BLOCK hold/observer narration even while
// the GLOBAL holdNarrationShadowMode stays shadow (true). These tests pin that the
// per-call enforce flag flips the verdict WITHOUT touching the global message()-tool
// path, which stays shadow as Sami specified.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decide } from "./rules.js";

const LEAK = "Holding. That's Sami and DRO discussing my memory architecture and how the spam guard works.";
const conv = "-1009999000222";
const sk = `agent:main:telegram:group:${conv}`;

test("enforce: leak line is HARD-blocked on the resend path even in global shadow", () => {
  const r = decide({ channel: "telegram", conv, content: LEAK, sessionKey: sk, enforceHoldNarration: true });
  assert.equal(r.allow, false, `expected block, got ${r.reason}`);
  assert.equal(r.reason, "hold_narration_blocked");
});

test("shadow: same leak line is NOT hold-blocked without the flag (global stays shadow)", () => {
  // The global message()-tool path passes no enforceHoldNarration; with
  // holdNarrationShadowMode:true it must fall through the hold-narration gate.
  const r = decide({ channel: "telegram", conv, content: LEAK, sessionKey: sk });
  assert.notEqual(r.reason, "hold_narration_blocked");
});

test("enforce: a genuine reply is NOT flipped to hold_narration_blocked by the flag", () => {
  // enforceHoldNarration only tightens the hold-narration gate; non-hold content
  // must take its normal routing verdict, never the hold-narration reason.
  const r = decide({ channel: "telegram", conv, content: "The invoice total is $1,240 due Friday", sessionKey: sk, enforceHoldNarration: true });
  assert.notEqual(r.reason, "hold_narration_blocked");
});

test("enforce: 'Holding steady...' genuine reply is not hold-blocked (matcher precision holds under enforce)", () => {
  const r = decide({ channel: "telegram", conv, content: "Holding steady on the numbers, revenue is up 12%", sessionKey: sk, enforceHoldNarration: true });
  assert.notEqual(r.reason, "hold_narration_blocked");
});
