// Fix A tests (Sami msg 2325): hold-narration content NET.
// Covers (1) matcher precision on the 2026-07-18 leak class, (2) that the SHIPPED
// shadow config keeps decide() verdict-inert (logs a detect, never blocks).
import { test } from "node:test";
import assert from "node:assert/strict";
import { looksLikeHoldNarration, looksLikeHoldNarrationShadow, decide } from "./rules.js";

const LEAK = "Holding. That's Sami and DRO discussing my memory architecture and how the spam guard works.";

test("A: matcher catches the exact leak line", () => {
  assert.equal(looksLikeHoldNarration(LEAK), true);
});

test("A: enforce matcher catches ONLY the leak signature (P1+P3)", () => {
  // Post 2026-09-13 split: looksLikeHoldNarration is the enforce predicate and
  // fires only on the leak-signature patterns (bare "Holding." OR "that's X and Y
  // discussing"). The broader observer/human-to-human phrasings moved to shadow.
  for (const t of [
    "Holding.",
    "Holding",
    LEAK, // full leak line (P1 + P3 together)
    "That's DRO and Sami discussing the migration plan", // P3 alone
  ]) assert.equal(looksLikeHoldNarration(t), true, t);
});

test("A: shadow matcher catches the broader class (P2, P4-P8), enforce does not", () => {
  for (const t of [
    "I'm just observing the thread for now",     // P7
    "Not my turn to jump in here",               // P6
    "human-to-human conversation, staying out",  // P4
    "Staying quiet on this one",                 // P2
    "Letting them sort it out",                  // P8
    "not addressed to me",                       // P5
  ]) {
    assert.equal(looksLikeHoldNarrationShadow(t), true, `shadow expected: ${t}`);
    assert.equal(looksLikeHoldNarration(t), false, `enforce must NOT fire: ${t}`);
  }
});

test("A: matcher does NOT fire on genuine replies (precision)", () => {
  for (const t of [
    "Holding steady on the numbers, revenue is up 12%",
    "Holding off on the deploy until Sami reviews",
    "Holding the line at $200",
    "That's a great question, here's the answer",
    "The invoice total is $1,240 due Friday",
    "Your order shipped, tracking is 1Z999",
    "",
    null,
    undefined,
  ]) assert.equal(looksLikeHoldNarration(t), false, String(t));
});

test("A: SHIPPED shadow config is verdict-inert (detect only, never blocks)", () => {
  // The shipped config has holdNarrationShadowMode:true, so a solicited/allowed
  // send carrying hold-narration content must still be allowed — the gate only logs.
  // Open a window by addressing Alfred, then send the leak content back into it.
  const conv = "-1009999000111";
  const sk = `agent:main:telegram:group:${conv}`;
  // Prime an addressed window (name trigger) via a synthetic inbound decide is not
  // needed here: with no window + not allowlisted, a non-hold send is blocked
  // (unsolicited_not_addressed). The KEY assertion is that adding hold content does
  // not FLIP an otherwise-allowed verdict, and does not create a NEW block reason.
  const nonHold = decide({ channel: "telegram", conv, content: "regular reply text", sessionKey: sk });
  const hold = decide({ channel: "telegram", conv, content: LEAK, sessionKey: sk });
  // In shadow, the reason must never be the enforce reason.
  assert.notEqual(hold.reason, "hold_narration_blocked");
  // And the hold verdict must match the non-hold baseline (content did not change routing).
  assert.equal(hold.allow, nonHold.allow, `hold=${hold.reason} base=${nonHold.reason}`);
});
