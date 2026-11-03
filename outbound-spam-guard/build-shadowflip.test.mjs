// Back-test the shadow-flip + associated fixes (2026-09-16). Each subtest
// replays an evidence row from the Card 1/Card 2/BHC report and asserts the
// post-fix decision.
//
// SCOPE: pure decide()/isCronDestinationAllowlisted/cronDedupGateEarly checks
// against the LIVE config.json (which now has automationScopeShadowMode=false).
// HOOK 4 dedup lives in index.js and cannot be reached without a running
// gateway — a separate assertion below reaches into the exported helper.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  decide, isCronDestinationAllowlisted, cronDedupCheck, cronDedupGateEarly,
  parseCronSessionKey, readConfig, isStandingAllowlisted,
  recordAutomationSession,
} from "./rules.js";

const cfg = readConfig();

// ---- gate 1: automationScopeShadowMode must be FALSE after the flip ----
test("flip: automationScopeShadowMode is now false", () => {
  assert.equal(cfg.automationScopeShadowMode, false);
});

// ---- gate 2: BHC conv is now in allowlistConversationIds ----
test("bhc: -1001754361256 is now on allowlistConversationIds", () => {
  assert.ok(cfg.allowlistConversationIds.includes("-1001754361256"));
  assert.equal(
    isStandingAllowlisted({ conv: "-1001754361256", threadId: null, topicName: null }, cfg),
    true,
  );
});

// ---- gate 3: :1 synthesis in isCronDestinationAllowlisted ----
test("match-key: threadId=null matches allowlist entry channel:conv:1", () => {
  // -1003716119745:1 is on the allowlist; a chat-level cron (threadId=null) must resolve.
  assert.equal(
    isCronDestinationAllowlisted({ channel: "telegram", conv: "-1003716119745", threadId: null }, cfg),
    true,
  );
  // Also without channel (defensive)
  assert.equal(
    isCronDestinationAllowlisted({ channel: "telegram", conv: "-1003716119745", threadId: "" }, cfg),
    true,
  );
});

test("match-key: existing non-suffixed entry still matches (regression)", () => {
  // -1001917613920 is on the allowlist as bare "telegram:-1001917613920"
  assert.equal(
    isCronDestinationAllowlisted({ channel: "telegram", conv: "-1001917613920", threadId: null }, cfg),
    true,
  );
});

test("match-key: an unrelated destination still misses", () => {
  assert.equal(
    isCronDestinationAllowlisted({ channel: "telegram", conv: "-1009999999999", threadId: null }, cfg),
    false,
  );
});

// ---- gate 4: cronDedupGateEarly blocks a same-body cron watchdog re-fire ----
test("reply_quote-early: watchdog re-fire (new run:<uuid>) same body -> cron_dedup_block", () => {
  const ctx1 = {
    sessionKey: "agent:main:cron:00000000-0000-0000-0000-000000000001:run:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    channel: "telegram", conv: "-1009000000900", threadId: "1",
    content: "**911 Deploy Live** — watchdog dup body",
  };
  const ctx2 = { ...ctx1, sessionKey: ctx1.sessionKey.replace("aaaaaaaa", "bbbbbbbb") }; // new run:<uuid>
  // Prod pathway: agent_turn_prepare stamps the sessionKey before decide runs.
  recordAutomationSession(ctx1.sessionKey);
  recordAutomationSession(ctx2.sessionKey);
  const first = cronDedupGateEarly(ctx1, cfg);
  assert.equal(first, null, "first fire records, does not block");
  const second = cronDedupGateEarly(ctx2, cfg);
  assert.ok(second && second.allow === false, "second same-body fire should block");
  assert.equal(second.reason, "cron_dedup_block");
});

test("reply_quote-early: non-cron reply is not touched", () => {
  const ctx = {
    sessionKey: "agent:main:telegram:group:-1009000000901",
    channel: "telegram", conv: "-1009000000901", threadId: "1",
    content: "regular human-reply",
  };
  assert.equal(cronDedupGateEarly(ctx, cfg), null);
});

// ---- gate 5: automation carve-out now BLOCKS a non-allowlisted destination ----
test("automation: cron to a non-allowlisted destination falls through (no fast-allow)", () => {
  const sk = "agent:main:cron:00000000-0000-0000-0000-000000000999:run:cccccccc-cccc-cccc-cccc-cccccccccccc";
  recordAutomationSession(sk);
  const d = decide({
    channel: "telegram", conv: "-1009000000999", threadId: null,
    content: "cron body", sessionKey: sk, isReply: false,
  });
  // With shadow=false + not on scope + no dup, code falls through to the normal decision path.
  // With no addressed window / no allowlist / not DM / not command, it must land at unsolicited_not_addressed.
  assert.equal(d.allow, false);
  assert.equal(d.reason, "unsolicited_not_addressed");
});

// ---- gate 6: same body 30s apart to same dest via automation path -> cron_dedup_block ----
test("automation: rapid_dup (same body, same jobId, same dest, <60s) blocks after flip", () => {
  const sk1 = "agent:main:cron:11111111-1111-1111-1111-111111111111:run:dddddddd-dddd-dddd-dddd-dddddddddddd";
  const sk2 = sk1.replace("dddddddd", "eeeeeeee");
  const t0 = Date.now();
  recordAutomationSession(sk1, t0);
  recordAutomationSession(sk2, t0 + 30_000);
  const base = {
    channel: "telegram", conv: "-1002167535790", threadId: "15404",
    content: "**Comments & Media Sync** heads-up body — dup test",
    isReply: false,
  };
  const first = decide({ ...base, sessionKey: sk1 }, t0);
  assert.equal(first.allow, true);
  assert.equal(first.reason, "automation");
  const second = decide({ ...base, sessionKey: sk2 }, t0 + 30_000);
  assert.equal(second.allow, false, "rapid_dup should now block");
  assert.equal(second.reason, "cron_dedup_block");
});

// ---- gate 7: legit enrolled destination allows on first fire ----
test("enrolled: telegram:-1002167535790:15383 allows on first fire", () => {
  const sk = "agent:main:cron:22222222-2222-2222-2222-222222222222:run:ffffffff-ffff-ffff-ffff-ffffffffffff";
  recordAutomationSession(sk);
  const d = decide({
    channel: "telegram", conv: "-1002167535790", threadId: "15383",
    content: "add-guests cron ping", sessionKey: sk, isReply: false,
  });
  assert.equal(d.allow, true);
  assert.equal(d.reason, "automation");
});

// ---- gate 8: BHC card send (threadId=null, no topicName) now resolves via allowlistConversationIds ----
test("bhc: standing allow catches a threadId=null chat-level send (allowlistConversationIds path)", () => {
  const key = "telegram:-1001754361256";
  // Not via decide(); the direct call proves the standing rule is what changes the outcome.
  assert.equal(
    isStandingAllowlisted({ conv: "-1001754361256", threadId: null, topicName: null }, cfg),
    true,
  );
  // Sanity: the ONLY reason this now works is the new allowlistConversationIds entry.
  // Prove the topicNames path still can't reach BHC without threadId set.
  assert.equal(
    isStandingAllowlisted({ conv: "-1001754361256", threadId: null, topicName: null },
                          { ...cfg, allowlistConversationIds: cfg.allowlistConversationIds.filter(x => x !== "-1001754361256") }),
    false,
  );
});
