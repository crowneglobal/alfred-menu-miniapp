import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, recordInbound, recordSelfMessage, replyTargetsSelf, recordInboundMessage, recordInboundState, readConfig } from "./rules.js";
import * as rules from "./rules.js";

// ======================================================================
// Build for Sami msg 2194 (2026-07-16): reply-to-Alfred re-address.
//   A human who REPLIES to one of Alfred's own messages after the 15-min
//   addressed-window expired is genuinely addressing Alfred (the Airwallex
//   silence: Darren's reply landed 4m50s past expiry). Detect the reply
//   target = an Alfred message and open a FRESH window regardless of TTL.
// ======================================================================

// ---- replyTargetsSelf signal (a): parent id resolves to a recorded self-send -------
test("replyTargetsSelf: reply to a captured self-message => isSelf via self_parent", () => {
  const conv = "-1009400000001", channel = "telegram";
  recordSelfMessage({ channel, conv, messageId: "5001" });
  const r = replyTargetsSelf({ channel, conv, replyToId: "5001", replyToSenderId: null }, { selfSenderIds: [] });
  assert.equal(r.isSelf, true);
  assert.equal(r.via, "self_parent");
});

// ---- replyTargetsSelf signal (b): target author id is a configured self id ---------
// Covers the MCP-tool send that message_sent never captured (no self_parent on record).
test("replyTargetsSelf: reply whose author is a self id => isSelf via self_sender", () => {
  const conv = "-1009400000002", channel = "telegram";
  // parent NOT recorded (simulates an MCP-tool send) => only the sender signal can fire.
  const r = replyTargetsSelf(
    { channel, conv, replyToId: "9999", replyToSenderId: "1675873115" },
    { selfSenderIds: ["1675873115"] },
  );
  assert.equal(r.isSelf, true);
  assert.equal(r.via, "self_sender");
});

// ---- replyTargetsSelf negative: unknown parent + non-self sender => not self --------
test("replyTargetsSelf: reply to a human message => not self", () => {
  const conv = "-1009400000003", channel = "telegram";
  recordInboundMessage({ channel, conv, messageId: "7001" }, { addressed: false }); // a human inbound, self:false
  const r = replyTargetsSelf(
    { channel, conv, replyToId: "7001", replyToSenderId: "1078092674" },
    { selfSenderIds: ["1675873115"] },
  );
  assert.equal(r.isSelf, false);
  assert.equal(r.via, null);
});

// ---- integration: a reply-opened window makes the follow-up send solicited ----------
// This is what the inbound hook does when replyToSelfOpensWindow is enforced: it calls
// recordInbound(trigger:"reply"). decide() must then judge the follow-up solicited even
// though NO prior name/@mention window exists (the expired-window case).
test("reply-opened window => un-@mentioned follow-up is solicited (Airwallex fix)", () => {
  const conv = "-1009400000004", threadId = "0", channel = "telegram";
  // No prior window at all (prior one expired). The reply opens a fresh one, addresser=Darren.
  recordInbound({ channel, conv, threadId, trigger: "reply", senderId: "1078092674" });
  const d = decide({ channel, conv, threadId, content: "Airwallex did flag it", sessionKey: "t-r1", isReply: false });
  assert.equal(d.allow, true);
  assert.equal(d.reason, "solicited");
});

// ---- without the reply-open, the same un-addressed send stays blocked ---------------
test("no reply-open => un-addressed follow-up stays blocked", () => {
  const conv = "-1009400000005", threadId = "0", channel = "telegram";
  const d = decide({ channel, conv, threadId, content: "cold follow-up", sessionKey: "t-r2", isReply: false });
  assert.equal(d.allow, false);
  assert.equal(d.reason, "unsolicited_not_addressed");
});

// ---- the fresh window is addresser-scoped: a DIFFERENT participant does not ride it --
// A reply-open is scoped to the replier; a third party's un-addressing send still gates.
test("reply-opened window is addresser-scoped (rule g still holds)", () => {
  const conv = "-1009400000006", threadId = "0", channel = "telegram";
  // Darren opens via reply-to-Alfred; then a different sender posts an un-addressed line.
  recordInbound({ channel, conv, threadId, trigger: "reply", senderId: "1078092674" });
  // Simulate the latest inbound now being from someone else, not addressing Alfred.
  recordInboundState({ channel, conv, threadId, addressed: false, senderId: "9000001" });
  const d = decide({ channel, conv, threadId, content: "answer to the third party", sessionKey: "t-r3", isReply: false });
  // windowScope enforcing => a non-addresser continuation is not solicited UNLESS the
  // window-refresh leniency is enforced, in which case a real (non-synced) participant
  // legitimately keeps the window alive (Sami msg 2269 Kraken flip).
  const cfg = rules.readConfig();
  if (!cfg.windowScopeShadowMode && cfg.windowRefreshShadowMode) {
    assert.equal(d.allow, false);
  } else if (!cfg.windowScopeShadowMode) {
    assert.equal(d.reason, "solicited_window_refresh");
  }
});
