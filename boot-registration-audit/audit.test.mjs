// Tests for boot-registration-audit parseDoctor (Sami msg 2223, 2026-07-17).
// Run: node --test audit.test.mjs
process.env.NODE_TEST_CONTEXT = "1";
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDoctor } from "./index.js";

const EXPECTED = ["outbound-spam-guard", "rules-enforcer", "safety-guardrails", "send-fallback"];

// Real doctor output shape (all four loaded).
const ALL_OK = `
[outbound-spam-guard] registered ✓ dryRun=false | ENFORCING: rapidFireShadowMode | SHADOW: none
[rules-enforcer] Plugin registered ✓ — watching for: #Rules, @mention auto-nudge
[safety-guardrails] registered ✓ (before_tool_call parrot/ack gate, shadow=false; narration shadow=false)
[send-fallback] registered ✓ (Case-A zero-send fallback delivery)
Compatibility:
- safety-guardrails is hook-only. [info]
`;

// The exact failure mode: safety-guardrails silently dropped (its line absent).
const SG_DROPPED = `
[outbound-spam-guard] registered ✓ dryRun=false | ENFORCING: rapidFireShadowMode | SHADOW: none
[rules-enforcer] Plugin registered ✓ — watching for: #Rules, @mention auto-nudge
[send-fallback] registered ✓ (Case-A zero-send fallback delivery)
`;

test("all four registered → ok, no missing", () => {
  const r = parseDoctor(ALL_OK, EXPECTED);
  assert.equal(r.ok, true);
  assert.deepEqual(r.missing, []);
  assert.deepEqual(r.present.sort(), [...EXPECTED].sort());
});

test("safety-guardrails dropped → not ok, flagged missing", () => {
  const r = parseDoctor(SG_DROPPED, EXPECTED);
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, ["safety-guardrails"]);
  assert.ok(r.present.includes("outbound-spam-guard"));
  assert.ok(r.present.includes("send-fallback"));
});

test("empty output → everything missing", () => {
  const r = parseDoctor("", EXPECTED);
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing.sort(), [...EXPECTED].sort());
});

test("a substring name is not matched by a different bracket tag", () => {
  // guard against a bogus '[send-fallback-x] registered ✓' satisfying 'send-fallback'
  const tricky = "[send-fallback-x] registered ✓\n";
  const r = parseDoctor(tricky, ["send-fallback"]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, ["send-fallback"]);
});
