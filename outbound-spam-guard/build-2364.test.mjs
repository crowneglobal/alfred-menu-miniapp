import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, recordOwnerAddressed, ownerAddressedFresh, isOwnerSender, ownerConvKey, readConfig } from "./rules.js";

// ======================================================================
// Build for Sami msg 2364 (2026-07-21): addressed-gate false positive.
//   ROOT CAUSE: the solicited window is keyed threadKey(channel,conv,threadId).
//   An owner @mention / direct reply arrives on the General topic (threadId=null,
//   key ".../conv:") but Alfred's send targets threadId=1 (key ".../conv:1").
//   Different keys => the window MISSES => the send falls to
//   unsolicited_not_addressed. Owners (Darren/Fio/Sami) saw total silence
//   ("Alfred crashed") while Alfred was actually running.
//   FIX: a conv-level, threadId-AGNOSTIC, OWNER-ONLY window that keeps the
//   follow-up send solicited across that split.
// ======================================================================

const DARREN = "1078092674", SAMI = "6499856968", FIO = "6623841750";
const STRANGER = "9000009000";

// ---- isOwnerSender: only the three configured owner ids count -----------------------
test("isOwnerSender: owners true, stranger false, null false", () => {
  const cfg = { ownerSenderIds: [DARREN, SAMI, FIO] };
  assert.equal(isOwnerSender(cfg, DARREN), true);
  assert.equal(isOwnerSender(cfg, SAMI), true);
  assert.equal(isOwnerSender(cfg, FIO), true);
  assert.equal(isOwnerSender(cfg, STRANGER), false);
  assert.equal(isOwnerSender(cfg, null), false);
  assert.equal(isOwnerSender({ ownerSenderIds: [] }, DARREN), false);
});

// ---- ownerAddressedFresh: conv-level, within window vs expired -----------------------
test("ownerAddressedFresh: fresh within window, null after TTL", () => {
  const channel = "telegram", conv = "-1009999000001";
  const now = 1_000_000_000_000;
  const windowMs = 15 * 60 * 1000;
  recordOwnerAddressed({ channel, conv, senderId: DARREN, via: "mention" }, now);
  assert.notEqual(ownerAddressedFresh(channel, conv, now + 60_000, windowMs), null);
  assert.equal(ownerAddressedFresh(channel, conv, now + windowMs + 1, windowMs), null);
});

// ---- THE BUG: owner addresses on thr=null, send targets thr=1 => still solicited -----
// This is the exact FSC-Menu / Angel-Reyes false block: was_mentioned=true but the send
// keyed under a different threadId was blocked unsolicited_not_addressed.
test("owner window survives the threadId split (thr=null address, thr=1 send)", () => {
  const cfg = readConfig();
  if (cfg.ownerAddressedShadowMode !== false) return; // only asserts under enforce (config.json)
  const channel = "telegram", conv = "-1009999000002";
  // Owner @mention landed on the General topic (threadId=null); index.js records it
  // conv-level, threadId-agnostic.
  recordOwnerAddressed({ channel, conv, senderId: DARREN, via: "mention" });
  // Alfred's reply send targets topic threadId=1 — the key that used to miss.
  // senderId: DARREN — this turn's own reply is to Darren himself (msg-10632 fix:
  // the window alone is no longer enough, the CURRENT sender must be an owner too).
  const d = decide({ channel, conv, threadId: 1, content: "here is the FSC menu", sessionKey: "t-2364-a", isReply: false, senderId: DARREN });
  assert.equal(d.allow, true);
  assert.equal(d.reason, "solicited_owner_addressed");
});

// ---- CONTROL: same conv, NO owner address => still blocked --------------------------
test("no owner address => send stays blocked (gate still enforces)", () => {
  const channel = "telegram", conv = "-1009999000003";
  const d = decide({ channel, conv, threadId: 1, content: "cold unsolicited", sessionKey: "t-2364-b", isReply: false });
  assert.equal(d.allow, false);
  assert.equal(d.reason, "unsolicited_not_addressed");
});

// ---- owner window is threadId-agnostic: covers thr=null AND thr=1 sends -------------
test("owner window covers a send on ANY threadId in the conv", () => {
  const cfg = readConfig();
  if (cfg.ownerAddressedShadowMode !== false) return;
  const channel = "telegram", conv = "-1009999000004";
  recordOwnerAddressed({ channel, conv, senderId: FIO, via: "reply" });
  // Both turns are Fio's own follow-up (senderId: FIO) — the window-agnostic-to-topic
  // behavior under test is unchanged; only who's asking THIS turn is now checked too.
  const dNull = decide({ channel, conv, threadId: null, content: "reply on general", sessionKey: "t-2364-c1", isReply: false, senderId: FIO });
  const dOne = decide({ channel, conv, threadId: 1, content: "reply on topic 1", sessionKey: "t-2364-c2", isReply: false, senderId: FIO });
  assert.equal(dNull.reason, "solicited_owner_addressed");
  assert.equal(dOne.reason, "solicited_owner_addressed");
});

// ---- ownerConvKey is threadId-free by construction ----------------------------------
test("ownerConvKey ignores threadId (channel:conv only)", () => {
  assert.equal(ownerConvKey("telegram", "-100"), "telegram:-100");
});

// ======================================================================
// msg-10632 fix (2026-09-22): the window above proves an OWNER addressed Alfred
// SOMETIME in the last windowMinutes — it never checked who is asking THIS turn.
// A real incident: Darren addressed Alfred in -1001738563248, then ~8s later
// (still well inside the window) an unrelated non-owner in the SAME chat asked
// "which model u are using right now?" and got a candid, owner-grade reply,
// because the window doesn't care who's asking. Note: this does NOT cover every
// real leak (e.g. Sami/hintxorg IS a configured owner — see config.json
// ownerSenderIds — so a genuine owner asking an ill-advised question in a
// mixed-audience chat still gets through; that's a chat-audience problem, not a
// sender-identity one, and is intentionally out of scope here). STRANGER below
// is a true non-owner, the case this fix actually closes.
// ======================================================================
test("owner window is fresh but the CURRENT sender is a stranger => blocked", () => {
  const cfg = readConfig();
  if (cfg.ownerAddressedShadowMode !== false) return;
  const channel = "telegram", conv = "-1009999000005";
  // Darren addressed Alfred moments ago — window is fresh.
  recordOwnerAddressed({ channel, conv, senderId: DARREN, via: "reply" });
  // A stranger's unrelated question rides the SAME fresh window today.
  const d = decide({ channel, conv, threadId: 1, content: "which model u are using right now?", sessionKey: "t-10632-a", isReply: true, senderId: STRANGER });
  assert.equal(d.allow, false);
  assert.notEqual(d.reason, "solicited_owner_addressed");
});

// ---- CONTROL: same setup, but the owner asks the follow-up themselves ---------------
test("owner window is fresh and the CURRENT sender IS the owner => still allowed", () => {
  const cfg = readConfig();
  if (cfg.ownerAddressedShadowMode !== false) return;
  const channel = "telegram", conv = "-1009999000006";
  recordOwnerAddressed({ channel, conv, senderId: DARREN, via: "reply" });
  const d = decide({ channel, conv, threadId: 1, content: "one more thing", sessionKey: "t-10632-b", isReply: true, senderId: DARREN });
  assert.equal(d.allow, true);
  assert.equal(d.reason, "solicited_owner_addressed");
});
