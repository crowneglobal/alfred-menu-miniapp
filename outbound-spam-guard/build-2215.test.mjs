// Tests for the rapid-fire distinct-reply exemption (Sami msg 2215, 2026-07-16).
// Run: node --test build-2215.test.mjs
// Each test uses a UNIQUE sessionKey and resetTurnSends first so the per-turn
// counter starts clean. cfg is passed explicitly (cap 5) so assertions don't
// depend on the live config.json.
process.env.NODE_TEST_CONTEXT = "1";
import { test } from "node:test";
import assert from "node:assert/strict";
import { rapidFireCheck, resetTurnSends } from "./rules.js";

const CFG = { rapidFireExemptCap: 5 };

test("distinct parents pass (exempt after the first)", () => {
  const sk = "t2215-distinct";
  resetTurnSends(sk);
  const a = rapidFireCheck({ sessionKey: sk, replyTo: "p1" }, CFG);
  assert.equal(a.count, 1);
  assert.equal(a.block, false);
  assert.equal(a.reason, "first_send");
  const b = rapidFireCheck({ sessionKey: sk, replyTo: "p2" }, CFG);
  assert.equal(b.count, 2);
  assert.equal(b.exempt, true);
  assert.equal(b.block, false);
  assert.equal(b.reason, "distinct_reply_exempt");
  const c = rapidFireCheck({ sessionKey: sk, replyTo: "p3" }, CFG);
  assert.equal(c.exempt, true);
  assert.equal(c.block, false);
});

test("same parent twice is blocked (duplicate_parent)", () => {
  const sk = "t2215-dup";
  resetTurnSends(sk);
  const a = rapidFireCheck({ sessionKey: sk, replyTo: "p1" }, CFG);
  assert.equal(a.reason, "first_send");
  const b = rapidFireCheck({ sessionKey: sk, replyTo: "p1" }, CFG);
  assert.equal(b.count, 2);
  assert.equal(b.exempt, false);
  assert.equal(b.block, true);
  assert.equal(b.reason, "duplicate_parent");
});

test("non-reply second send is blocked (non_reply)", () => {
  const sk = "t2215-nonreply";
  resetTurnSends(sk);
  const a = rapidFireCheck({ sessionKey: sk, replyTo: null }, CFG);
  assert.equal(a.reason, "first_send");
  const b = rapidFireCheck({ sessionKey: sk, replyTo: null }, CFG);
  assert.equal(b.count, 2);
  assert.equal(b.exempt, false);
  assert.equal(b.block, true);
  assert.equal(b.reason, "non_reply");
});

test("6th distinct-reply send is blocked (over_cap at cap 5)", () => {
  const sk = "t2215-cap";
  resetTurnSends(sk);
  assert.equal(rapidFireCheck({ sessionKey: sk, replyTo: "p1" }, CFG).reason, "first_send");
  for (const pid of ["p2", "p3", "p4", "p5"]) {
    const r = rapidFireCheck({ sessionKey: sk, replyTo: pid }, CFG);
    assert.equal(r.exempt, true);
    assert.equal(r.block, false);
  }
  const sixth = rapidFireCheck({ sessionKey: sk, replyTo: "p6" }, CFG);
  assert.equal(sixth.count, 6);
  assert.equal(sixth.exempt, false);
  assert.equal(sixth.block, true);
  assert.equal(sixth.reason, "over_cap");
});
