// Forum-topic threadKey normalization (Sami msg 978, 2026-07-28). Run: node build-978-topic-key.test.mjs
// BUG: the receive-side conversationId keeps a ":topic:<n>" infix INSIDE conv
// ("telegram:-100...:topic:14533"), but the send-side bare target ("telegram:-100...")
// does not. parseTarget splits on the FIRST colon only, so conv differs across the two
// sides, and ownerConvKey / threadKey / every conv-keyed window split and never match.
// Result seen live: EVERY owner reply in a forum topic was blocked
// unsolicited_not_addressed (DRO's 4 replies in WALF Guests topic 14533). Fix: parseTarget
// strips the ":topic:<n>" infix so both sides produce an identical conv; the topic is
// carried by threadId, never by conv.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseTarget, decide, recordOwnerAddressed, recordSelfMessage, readConfig,
  threadKey, recordInbound,
} from "./rules.js";

const DRO = "1078092674"; // owner (cfg.ownerSenderIds)
// Each scenario uses a DISTINCT group id (NOT in any allowlist) so a conv-level owner
// window opened in one test cannot leak into another — the same isolation the existing
// suite (build-2364) uses. The point being proven is that the RECEIVE-side ":topic:"
// conv and the SEND-side bare conv collapse to the SAME key within one scenario.
const g = (id) => ({ RECV: `telegram:${id}:topic:14533`, SEND: `telegram:${id}`, ID: id });

test("parseTarget: recv-side and send-side convs are identical (topic stripped)", () => {
  const { RECV, SEND, ID } = g("-1009770000001");
  const recv = parseTarget(RECV).conv;
  const send = parseTarget(SEND).conv;
  assert.equal(recv, ID, "recv conv must not carry the :topic: infix");
  assert.equal(send, ID);
  assert.equal(recv, send, "both sides must produce the same conv");
});

test("owner reply in a forum topic DELIVERS (was unsolicited_not_addressed)", () => {
  const cfg = readConfig();
  if (cfg.ownerAddressedShadowMode !== false) return; // only meaningful when gate is live
  const { RECV, SEND } = g("-1009770000002");
  // Inbound: owner @-addresses Alfred in the topic -> records with the RECEIVE-side conv.
  recordOwnerAddressed({ channel: "telegram", conv: parseTarget(RECV).conv, senderId: DRO, via: "mention" });
  // Outbound: Alfred replies -> send lands with the SEND-side conv + topic threadId.
  // senderId: DRO (msg-10632 fix) — this turn's reply is to DRO himself.
  const d = decide({
    channel: "telegram", conv: parseTarget(SEND).conv, threadId: "14533",
    content: "on it", sessionKey: "t-978-owner", isReply: false, senderId: DRO,
  });
  assert.equal(d.allow, true);
  assert.equal(d.reason, "solicited_owner_addressed");
});

test("self reply in a forum topic DELIVERS (reply to Alfred's own in-topic message)", () => {
  const { RECV, SEND } = g("-1009770000003");
  // Inbound side recorded Alfred's own message under the receive-side conv.
  recordSelfMessage({ channel: "telegram", conv: parseTarget(RECV).conv, messageId: "978900001" });
  const d = decide({
    channel: "telegram", conv: parseTarget(SEND).conv, threadId: "14533",
    content: "following up", sessionKey: "t-978-self", isReply: true, replyTo: "978900001",
  });
  assert.equal(d.allow, true);
});

test("threadKey chokepoint: infix conv and bare conv collapse to ONE canonical key", () => {
  // The canonical form is infix-STRIPPED; topic is carried by threadId. This proves the
  // normalization lives in threadKey itself, not only in parseTarget, so a store and a lookup
  // can never diverge even if one side never routed conv through parseTarget.
  assert.equal(
    threadKey("telegram", "-1009770000004:topic:14533", "14533"),
    threadKey("telegram", "-1009770000004", "14533"),
    "recv-side infix conv and send-side bare conv must produce the same threadKey",
  );
});

test("solicited window MATCHES across recv/send in a forum topic (was hasMatch:false)", () => {
  const cfg = readConfig();
  if (cfg.windowScopeShadowMode !== false && cfg.windowScopeShadowMode !== true) return;
  const ID = "-1009770000005";
  // Store side deliberately passes the RAW recv conv WITH the ":topic:" infix (NOT through
  // parseTarget) to prove the threadKey chokepoint normalizes it. Lookup passes the bare conv.
  recordInbound({ channel: "telegram", conv: `${ID}:topic:14533`, threadId: "14533", trigger: "name", senderId: DRO });
  const d = decide({
    channel: "telegram", conv: ID, threadId: "14533",
    content: "reply in topic", sessionKey: "t-978-window", isReply: false,
  });
  assert.equal(d.allow, true, "a fresh in-topic name-address must open a matching solicited window");
  assert.equal(d.reason, "solicited");
});

test("guest UNADDRESSED in a forum topic still BLOCKS (no regression)", () => {
  // Fresh conv with NO owner window and NO self parent -> a plain unaddressed line.
  const { SEND } = g("-1009770000009");
  const d = decide({
    channel: "telegram", conv: parseTarget(SEND).conv, threadId: "14533",
    content: "random chatter from a guest", sessionKey: "t-978-guest", isReply: false,
  });
  assert.equal(d.allow, false);
  assert.equal(d.reason, "unsolicited_not_addressed");
});

// HOOK 4 recovery (Sami msg 2599). The message_sending wire-gate used to pass
// threadId:undefined, so decide()'s threadKey was topic-less and the stored in-topic
// window never matched (it limped through on the conv-level owner window instead of a
// clean key match). Fix: parseTarget recovers the topic id at the one parse chokepoint,
// and message_sending passes it to decide. These tests prove the recovery end-to-end.
test("parseTarget recovers the topic id from a :topic: target (HOOK 4)", () => {
  const p = parseTarget("telegram:-1009770000010:topic:14533");
  assert.equal(p.threadId, "14533", "topic id must be recovered, not discarded");
  assert.equal(p.conv, "-1009770000010", "conv stays infix-stripped");
});

test("parseTarget returns threadId:null for a bare (topic-less) target", () => {
  const p = parseTarget("telegram:-1009770000011");
  assert.equal(p.threadId, null);
  assert.equal(p.conv, "-1009770000011");
});

test("message_sending recovers threadId -> solicited window MATCHES (was hasMatch:false)", () => {
  const cfg = readConfig();
  if (cfg.windowScopeShadowMode !== false && cfg.windowScopeShadowMode !== true) return;
  const ID = "-1009770000012";
  // Store side: a fresh in-topic name-address opens the solicited window (receive conv).
  recordInbound({ channel: "telegram", conv: `${ID}:topic:81`, threadId: "81", trigger: "name", senderId: DRO });
  // Wire-gate side: message_sending derives conv+threadId ONLY from parseTarget of the
  // send target (no separate threadId, exactly what the hook now does). The recovered
  // threadId must make the key match the stored window.
  const { conv, threadId } = parseTarget(`telegram:${ID}:topic:81`);
  const d = decide({ channel: "telegram", conv, threadId, content: "reply in topic", sessionKey: "t-2599-hook4", isReply: false });
  assert.equal(d.allow, true, "recovered threadId must reopen the matching solicited window");
  assert.equal(d.reason, "solicited");
});

test("message_sending with threadId LOST (undefined) would NOT match — proves the bug", () => {
  const cfg = readConfig();
  if (cfg.windowScopeShadowMode !== false && cfg.windowScopeShadowMode !== true) return;
  const ID = "-1009770000013";
  recordInbound({ channel: "telegram", conv: `${ID}:topic:81`, threadId: "81", trigger: "name", senderId: DRO });
  // Simulate the OLD hook: topic dropped. The topic-less key cannot match the :81 window,
  // so it must fall through to unsolicited (this is the exact live failure msg 2599 fixed).
  const d = decide({ channel: "telegram", conv: ID, threadId: undefined, content: "reply in topic", sessionKey: "t-2599-oldbug", isReply: false });
  assert.equal(d.reason, "unsolicited_not_addressed");
});
