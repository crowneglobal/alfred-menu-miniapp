import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decide, recordInbound, recordInboundState, recordAutomationBreadcrumb, automationBreadcrumbAge } from "./rules.js";

// ======================================================================
// Build for Sami msg 2029 (2026-07-13):
//   #8 send-path @mention capture fix  — an authoritative wasMentioned opens
//      the solicited window even when the body lacks the literal name.
//   #7 announce-gate probe             — a shadow probe must not consume the
//      shared hourly rate-cap budget, and decide() judges an un-addressed
//      announce as unsolicited.
// ======================================================================

// ---- #8: a mention-opened window makes the follow-up send solicited ----------
test("#8 mention trigger opens the solicited window (simulates inbound_claim)", () => {
  const conv = "-1009000000101", threadId = "9";
  // inbound_claim now records BOTH the rule-g scope state AND opens the window
  // via recordInbound(trigger:"mention"), even though no literal "alfred" text.
  recordInboundState({ channel: "telegram", conv, threadId, addressed: true, senderId: "111" });
  recordInbound({ channel: "telegram", conv, threadId, trigger: "mention", senderId: "111" });
  const d = decide({ channel: "telegram", conv, threadId, content: "here is the thing", sessionKey: "t-m1", isReply: false });
  assert.equal(d.allow, true);
  assert.equal(d.reason, "solicited");
});

test("#8 no mention => no window => an un-addressed send stays blocked", () => {
  const conv = "-1009000000102", threadId = "9";
  // nothing recorded: not addressed, not allowlisted, not automation/dm.
  const d = decide({ channel: "telegram", conv, threadId, content: "cold open", sessionKey: "t-m2", isReply: false });
  assert.equal(d.allow, false);
  assert.equal(d.reason, "unsolicited_not_addressed");
});

// ---- #7: probe must not consume the shared rate-cap budget --------------------
test("#7 probe=true does not consume the hourly rate cap", () => {
  // A standing-allowlisted conv reaches the under-cap allow path (where the cap is
  // consumed). Many probe passes must NOT starve a subsequent real send.
  const conv = "-1002060595059", threadId = "77"; // in config.json allowlistConversationIds
  for (let i = 0; i < 20; i += 1) {
    const p = decide({ channel: "telegram", conv, threadId, content: "probe", sessionKey: "t-p", isReply: false, probe: true });
    assert.equal(p.allow, true, "probe should allow via standing allowlist");
  }
  // A real (non-probe) send still has budget because probes consumed none.
  const real = decide({ channel: "telegram", conv, threadId, content: "real", sessionKey: "t-p", isReply: false, probe: false });
  assert.equal(real.allow, true);
  assert.match(real.reason, /allowlist/);
});

// ---- #7: the announce gate's decision logic (what HOOK 4 logs/enforces) -------
test("#7 announce-gate decide() flags an un-addressed non-allowlisted announce", () => {
  const conv = "-1009000000103"; // not allowlisted, not a DM
  const d = decide({ channel: "telegram", conv, threadId: undefined, content: "blast", probe: true });
  assert.equal(d.allow, false);
  assert.equal(d.reason, "unsolicited_not_addressed");
});

test("#7 announce-gate decide() allows a legit allowlisted-conv announce", () => {
  // Read a live allowlisted conv from config so this doesn't rot when the
  // allowlist changes (it previously hardcoded -1002284654758, later dropped).
  const cfg = JSON.parse(readFileSync(new URL("./config.json", import.meta.url), "utf-8"));
  const conv = (cfg.allowlistConversationIds || []).find((c) => String(c).startsWith("-"));
  assert.ok(conv, "config should have at least one group allowlist conv");
  const d = decide({ channel: "telegram", conv, threadId: undefined, content: "daily card", probe: true });
  assert.equal(d.allow, true);
});

// ---- #9: announce-gate v2 breadcrumb (Sami msg 2036, extension-only) -----------
// agent_turn_prepare drops a time-stamped crumb on a cron/heartbeat turn; the
// message_sending hook treats a delivery within announceBreadcrumbTtlMs (30s) as a
// legit automation send. These validate the exact age math the hook compares.
test("#9 fresh breadcrumb is within TTL => cron delivery passes as automation", () => {
  const t0 = 1_000_000;
  recordAutomationBreadcrumb(t0);
  const ttl = 30000;
  const age = automationBreadcrumbAge(t0 + 10_000);
  assert.equal(age, 10_000);
  assert.ok(age <= ttl, "fresh crumb => announce_gate_automation_allow");
});

test("#9 stale breadcrumb exceeds TTL => delivery is judged by decide(), not auto-allowed", () => {
  const t0 = 2_000_000;
  recordAutomationBreadcrumb(t0);
  const ttl = 30000;
  const age = automationBreadcrumbAge(t0 + 40_000);
  assert.equal(age, 40_000);
  assert.ok(age > ttl, "stale crumb => falls through to decide()");
});
