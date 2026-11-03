// Unit tests for F1 fail-closed (item b). Run: node --test rulesgate.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { rulesGate } from "./index.js";

test("b: import failure fails CLOSED (no ungated relay)", () => {
  const g = rulesGate(null, true, { conv: "x" });
  assert.equal(g.relay, false);
  assert.equal(g.dryRun, false);
  assert.equal(g.reason, "rules_unavailable_failclosed");
});

test("b: a non-function decide also fails CLOSED", () => {
  const g = rulesGate(undefined, false, { conv: "x" });
  assert.equal(g.relay, false);
  assert.equal(g.dryRun, false);
});

test("b: engine present + allow => relay proceeds", () => {
  const g = rulesGate(() => ({ allow: true, reason: "solicited", dryRun: false }), false, {});
  assert.equal(g.relay, true);
  assert.equal(g.reason, "solicited");
});

test("b: engine present + shadow block still relays (dryRun true)", () => {
  const g = rulesGate(() => ({ allow: false, reason: "unsolicited_not_addressed", dryRun: true }), false, {});
  // relay=false but dryRun=true: caller's `!relay && !dryRun` is false => still relays.
  assert.equal(g.relay, false);
  assert.equal(g.dryRun, true);
});

test("b: engine present + enforced block holds (dryRun false)", () => {
  const g = rulesGate(() => ({ allow: false, reason: "unsolicited_not_addressed", dryRun: false }), false, {});
  assert.equal(g.relay, false);
  assert.equal(g.dryRun, false);
});
