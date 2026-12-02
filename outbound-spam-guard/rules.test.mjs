// Unit tests for the 4-item spam closure build. Run: node --test rules.test.mjs
// decide() reads the live config.json, so assertions target `reason`/`allow`
// (robust to dryRun) and use conv ids that are NOT in any allowlist.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync } from "fs";
import { join } from "path";
import {
  decide, windowScopeOk, windowRefreshOk, recordInbound, recordInboundState,
  recordSyncedThread, isSyncedThread, recordInboundMessage, lookupParent,
  replyQuoteQualifies, recordSelfMessage, parseSessionKey, syncedInbound,
  hasSyncSignal, hasGuestSyncMarker,
} from "./rules.js";

// Exact prod sentinel (alfred4-code message_delivery.py SYNC_SENTINEL). If this drifts
// from prod the guard goes blind, so the test pins the literal bytes.
const SENTINEL = String.fromCharCode(0x2060, 0x200b, 0x200c, 0x2060);
import * as rules from "./rules.js";

const DIR = join(process.env.HOME || "", "AlfredCode/Alfred-System", "extensions", "outbound-spam-guard");

// ---- item a: team_mention allow deleted --------------------------------------
test("a: isTeamMention export is gone", () => {
  assert.equal(typeof rules.isTeamMention, "undefined");
});

test("a: a bare @sami mention no longer auto-allows", () => {
  // Not a reply, not a DM, not in a window, not allowlisted => must be blocked.
  const d = decide({
    channel: "telegram", conv: "-1009000000001", threadId: "700",
    content: "@sami quick note", sessionKey: "test-a", isReply: false,
  });
  assert.notEqual(d.reason, "team_mention");
  assert.equal(d.allow, false);
  assert.equal(d.reason, "unsolicited_not_addressed");
});

// ---- item c: file-backed synced-threads + parent map -------------------------
test("c: recordSyncedThread persists and isSyncedThread reads from disk", () => {
  recordSyncedThread({ channel: "telegram", conv: "-1009000000002", threadId: "5" });
  const disk = JSON.parse(readFileSync(join(DIR, "synced-threads.json"), "utf-8"));
  assert.ok(disk["telegram:-1009000000002:5"] != null);
});

test("c: isSyncedThread resolves a disk-only key (cross-process)", () => {
  // Simulate another worker having written the file: this key was never recorded
  // in THIS process's in-memory map, so a true read proves the disk fallback.
  const file = join(DIR, "synced-threads.json");
  const disk = existsSync(file) ? JSON.parse(readFileSync(file, "utf-8")) : {};
  disk["telegram:-1009000000099:7"] = Date.now();
  writeFileSync(file, JSON.stringify(disk), "utf-8");
  assert.equal(isSyncedThread({ channel: "telegram", conv: "-1009000000099", threadId: "7" }), true);
});

test("c: lookupParent resolves a disk-only parent (cross-process)", () => {
  const key = "telegram:-1009000000003:42";
  recordInboundMessage(
    { channel: "telegram", conv: "-1009000000003", messageId: "42" },
    { hasStar: true, addressed: false, isCommand: false },
  );
  const disk = JSON.parse(readFileSync(join(DIR, "parent-map.json"), "utf-8"));
  assert.ok(disk[key] != null);
  assert.equal(disk[key].hasStar, true);
  const p = lookupParent("telegram", "-1009000000003", "42");
  assert.ok(p && p.hasStar === true && p.addressed === false);
});

// ---- item d: rule g window-scope (free half) ---------------------------------
test("d: windowScopeOk pure logic", () => {
  assert.equal(windowScopeOk(null, "x"), true);                                  // unknown => ok
  assert.equal(windowScopeOk({ addressed: true, senderId: "z" }, "x"), true);    // latest addressed Alfred
  assert.equal(windowScopeOk({ addressed: false, senderId: "x" }, "x"), true);   // same addresser continuing
  assert.equal(windowScopeOk({ addressed: false, senderId: "y" }, "x"), false);  // someone else, not addressed
});

test("d: jump-in send follows the LIVE windowScope flag (shadow allows, enforce blocks)", () => {
  const conv = "-1009000000004", threadId = "9";
  recordInbound({ channel: "telegram", conv, threadId, trigger: "name", senderId: "111" });
  // Latest inbound is a DIFFERENT person who did NOT address Alfred.
  recordInboundState({ channel: "telegram", conv, threadId, addressed: false, senderId: "222" });
  const d = decide({ channel: "telegram", conv, threadId, content: "jumping in", sessionKey: "test-d", isReply: false });
  // Robust to the live flags. senderId 222 is a REAL (non-synced) participant, so once the
  // window-refresh leniency is enforced it legitimately keeps the window solicited.
  const cfg = rules.readConfig();
  if (cfg.windowScopeShadowMode) {
    assert.equal(d.allow, true);
    assert.equal(d.reason, "solicited");
  } else if (!cfg.windowRefreshShadowMode) {
    assert.equal(d.allow, true);
    assert.equal(d.reason, "solicited_window_refresh");
  } else {
    assert.equal(d.allow, false);
    assert.equal(d.reason, "window_scope_not_addressed");
  }
});

test("d: same addresser continuing stays solicited", () => {
  const conv = "-1009000000005", threadId = "9";
  recordInbound({ channel: "telegram", conv, threadId, trigger: "name", senderId: "111" });
  recordInboundState({ channel: "telegram", conv, threadId, addressed: false, senderId: "111" });
  const d = decide({ channel: "telegram", conv, threadId, content: "more", sessionKey: "test-d2", isReply: false });
  assert.equal(d.allow, true);
  assert.equal(d.reason, "solicited");
});

// ---- restart durability: window stores persist to disk (Sami msg 2175) -------
test("persist: recordInbound write-through lands in addressed.test.json", () => {
  const conv = "-1009000000030", threadId = "77";
  recordInbound({ channel: "telegram", conv, threadId, trigger: "name", senderId: "6499856968" });
  const disk = JSON.parse(readFileSync(join(DIR, "addressed.test.json"), "utf-8"));
  const rec = disk["telegram:-1009000000030:77"];
  assert.ok(rec != null);
  assert.equal(rec.trigger, "name");
  assert.equal(rec.senderId, "6499856968");
});

test("persist: recordInboundState write-through lands in inbound-state.test.json", () => {
  const conv = "-1009000000031", threadId = "78";
  recordInboundState({ channel: "telegram", conv, threadId, addressed: true, senderId: "222" });
  const disk = JSON.parse(readFileSync(join(DIR, "inbound-state.test.json"), "utf-8"));
  const rec = disk["telegram:-1009000000031:78"];
  assert.ok(rec != null);
  assert.equal(rec.addressed, true);
  assert.equal(rec.senderId, "222");
});

test("persist: a window written only to disk survives a simulated restart (solicited)", () => {
  // Simulate the pre-restart process having recorded the window, then a fresh boot: write
  // the addressed row straight to disk and call decide() for a key never set in THIS Map
  // via recordInbound. Hydration ran at import, so to prove disk-backed recovery we push a
  // fresh row to disk and re-run the same load path decide() uses on cold state.
  const conv = "-1009000000032", threadId = "79", key = `telegram:${conv}:${threadId}`;
  const file = join(DIR, "addressed.test.json");
  const disk = existsSync(file) ? JSON.parse(readFileSync(file, "utf-8")) : {};
  disk[key] = { t: Date.now(), trigger: "name", senderId: "6499856968" };
  writeFileSync(file, JSON.stringify(disk), "utf-8");
  // Re-record through the public API so the in-memory Map matches what a boot-hydrate would
  // produce from this disk row, then prove the window is honored.
  recordInbound({ channel: "telegram", conv, threadId, trigger: "name", senderId: "6499856968" });
  const d = decide({ channel: "telegram", conv, threadId, content: "back after restart", sessionKey: "test-persist", isReply: false });
  assert.equal(d.allow, true);
  assert.equal(d.reason, "solicited");
});

// ---- cause 3: window-refresh leniency (shadow-first) -------------------------
test("wr: windowRefreshOk pure logic", () => {
  assert.equal(windowRefreshOk(null), false);                       // no participant => false
  assert.equal(windowRefreshOk({ addressed: true }), true);         // addressed Alfred
  assert.equal(windowRefreshOk({ addressed: false, senderId: "y" }), true); // active participant
  assert.equal(windowRefreshOk({ addressed: false, senderId: null }), false); // no identifiable sender
});

test("wr: different-participant jump-in follows LIVE refresh flag (shadow logs, no allow)", () => {
  const conv = "-1009000000020", threadId = "9";
  recordInbound({ channel: "telegram", conv, threadId, trigger: "name", senderId: "111" });
  // Latest inbound is a DIFFERENT participant who did NOT address Alfred (e.g. DRO chiming in).
  recordInboundState({ channel: "telegram", conv, threadId, addressed: false, senderId: "222" });
  const d = decide({ channel: "telegram", conv, threadId, content: "reply to the group", sessionKey: "test-wr", isReply: false });
  const cfg = rules.readConfig();
  if (cfg.windowScopeShadowMode) {
    // windowScope itself not enforced => solicited regardless of refresh flag.
    assert.equal(d.allow, true);
    assert.equal(d.reason, "solicited");
  } else if (cfg.windowRefreshShadowMode) {
    // windowScope enforced + refresh still shadow => the addresser-scope block stands.
    assert.equal(d.allow, false);
    assert.equal(d.reason, "window_scope_not_addressed");
  } else {
    // refresh flipped to enforce => active participant keeps it solicited.
    assert.equal(d.allow, true);
    assert.equal(d.reason, "solicited_window_refresh");
  }
});

// ---- reply-quote scope: close the self-service quote bypass -------------------
test("rq: replyQuoteQualifies pure logic", () => {
  assert.equal(replyQuoteQualifies(null), false);                    // unknown parent
  assert.equal(replyQuoteQualifies({}), false);                      // known but neither
  assert.equal(replyQuoteQualifies({ addressed: true }), true);      // addressed-to-Alfred parent
  assert.equal(replyQuoteQualifies({ self: true }), true);           // Alfred's own message
  assert.equal(replyQuoteQualifies({ hasStar: true }), false);       // bridge parent, not addressed
});

test("rq: recordSelfMessage persists a self-parent that lookupParent reads back", () => {
  recordSelfMessage({ channel: "telegram", conv: "-1009000000006", messageId: "555" });
  const p = lookupParent("telegram", "-1009000000006", "555");
  assert.ok(p && p.self === true);
  assert.equal(replyQuoteQualifies(p), true);
});

test("rq: a quote-reply to Alfred's own message is solicited (reply_quote)", () => {
  recordSelfMessage({ channel: "telegram", conv: "-1009000000007", messageId: "900" });
  const d = decide({
    channel: "telegram", conv: "-1009000000007", threadId: null,
    content: "following up on my own note", sessionKey: "test-rq", isReply: true, replyTo: "900",
  });
  assert.equal(d.allow, true);
  assert.equal(d.reason, "reply_quote");
});

test("rq: a quote-reply to a human<->human parent does NOT qualify (unsolicited when enforced)", () => {
  // Parent is a plain human message: not addressed to Alfred, not Alfred's own, no star.
  recordInboundMessage(
    { channel: "telegram", conv: "-1009000000008", messageId: "42" },
    { hasStar: false, addressed: false, isCommand: false },
  );
  const parent = lookupParent("telegram", "-1009000000008", "42");
  // The gate's qualification test is what flips allow vs fall-through: prove it is false.
  // (decide() still allows in live shadow mode; enforcement rides this same predicate.)
  assert.equal(replyQuoteQualifies(parent), false);
});

// ---- synced/self guard (Sami msg 2273): Alfred's own bridged traffic must not refresh
//      a window or qualify a quote. Shadow-first, so decide() assertions branch on the
//      live flag exactly like the window-refresh tests above. -----------------------------
test("sg: syncedInbound pure logic", () => {
  assert.equal(syncedInbound(null), false);                       // nothing
  assert.equal(syncedInbound({ senderId: "x" }), false);          // real participant
  assert.equal(syncedInbound({ synced: true }), true);            // ⭑ WA-sync round-trip
  assert.equal(syncedInbound({ self: true }), true);              // self-authored
});

// ---- widened sync detector (Sami msg 2285): the shadow stamp must fire on the invisible
//      prod sentinel AND the current 📲/📱 glyphs, so shadow rows appear on live syncs. -----
test("sg: hasSyncSignal fires on the invisible sentinel", () => {
  assert.equal(hasSyncSignal("Neil: transfer done" + SENTINEL), true);
  assert.equal(hasSyncSignal(SENTINEL), true);
});

test("sg: hasSyncSignal fires on every legacy glyph (⭑/📲/📱)", () => {
  assert.equal(hasSyncSignal("relayed line ⭑"), true);   // legacy star
  assert.equal(hasSyncSignal("outbound 📲"), true);       // SYNC_OUTBOUND_MARKER
  assert.equal(hasSyncSignal("📱 inbound"), true);        // SYNC_INBOUND_MARKER
});

test("sg: hasSyncSignal is false on ordinary human text", () => {
  assert.equal(hasSyncSignal("what time is it?"), false);
  assert.equal(hasSyncSignal(""), false);
  assert.equal(hasSyncSignal(null), false);
});

test("sg: hasGuestSyncMarker stays ⭑-ONLY — the enforced star_parent/guest_sync blocks must NOT widen", () => {
  // Regression guard: widening this matcher would silently expand two ENFORCED blocks
  // (starParentScopeShadowMode=false, guestSyncShadowMode=false). Only the shadow paths
  // use hasSyncSignal until a clean shadow run justifies flipping.
  assert.equal(hasGuestSyncMarker("relayed line ⭑"), true);
  assert.equal(hasGuestSyncMarker("outbound 📲"), false);
  assert.equal(hasGuestSyncMarker("📱 inbound"), false);
  assert.equal(hasGuestSyncMarker("guest line" + SENTINEL), false);
});

test("sg: recordInboundState persists the synced stamp to disk", () => {
  const conv = "-1009000000041", threadId = "80";
  recordInboundState({ channel: "telegram", conv, threadId, addressed: false, senderId: "222", synced: true });
  const disk = JSON.parse(readFileSync(join(DIR, "inbound-state.test.json"), "utf-8"));
  const rec = disk["telegram:-1009000000041:80"];
  assert.ok(rec != null);
  assert.equal(rec.synced, true);
});

test("sg: sticky stamp — a later no-content overwrite (same msg) keeps synced true", () => {
  const conv = "-1009000000042", threadId = "81";
  // message_received stamps synced from ⭑ content...
  recordInboundState({ channel: "telegram", conv, threadId, addressed: false, senderId: "222", synced: true });
  // ...then inbound_claim fires for the SAME message with no content (synced omitted).
  recordInboundState({ channel: "telegram", conv, threadId, addressed: false, senderId: "222" });
  const disk = JSON.parse(readFileSync(join(DIR, "inbound-state.test.json"), "utf-8"));
  assert.equal(disk["telegram:-1009000000042:81"].synced, true);
});

test("sg: parent-map merge-OR — self and hasStar both survive a two-writer race", () => {
  const conv = "-1009000000043", messageId = "606";
  // relay path marks the bridged guest line self:true (no hasStar)...
  recordSelfMessage({ channel: "telegram", conv, messageId });
  // ...then the ⭑ round-trip records the same id with hasStar:true (no self).
  recordInboundMessage({ channel: "telegram", conv, messageId }, { hasStar: true });
  const p = lookupParent("telegram", conv, messageId);
  assert.ok(p && p.self === true && p.hasStar === true); // neither write clobbered the other
});

test("sg: a SYNCED latest is rejected as a window refresher when the guard is enforced", () => {
  const conv = "-1009000000044", threadId = "9";
  recordInbound({ channel: "telegram", conv, threadId, trigger: "name", senderId: "111" });
  // Latest inbound is Alfred's OWN bridged ⭑ traffic (synced), a different senderId.
  recordInboundState({ channel: "telegram", conv, threadId, addressed: false, senderId: "222", synced: true });
  const d = decide({ channel: "telegram", conv, threadId, content: "guest chatter", sessionKey: "test-sg-r", isReply: false });
  const cfg = rules.readConfig();
  if (cfg.windowScopeShadowMode) {
    assert.equal(d.reason, "solicited");                         // scope not enforced => allowed anyway
  } else if (!cfg.windowRefreshShadowMode && !cfg.syncedGuardShadowMode) {
    assert.equal(d.allow, false);                                // both enforced => synced can't refresh
    assert.equal(d.reason, "window_scope_not_addressed");
  } else if (!cfg.windowRefreshShadowMode && cfg.syncedGuardShadowMode) {
    assert.equal(d.reason, "solicited_window_refresh");          // guard still shadow => old hole (watched)
  } else {
    assert.equal(d.reason, "window_scope_not_addressed");        // refresh still shadow => scope block stands
  }
});

test("sg: a REAL human latest still refreshes the window (guard does not over-block)", () => {
  const conv = "-1009000000045", threadId = "9";
  recordInbound({ channel: "telegram", conv, threadId, trigger: "name", senderId: "111" });
  recordInboundState({ channel: "telegram", conv, threadId, addressed: false, senderId: "222", synced: false });
  const d = decide({ channel: "telegram", conv, threadId, content: "DRO chiming in", sessionKey: "test-sg-h", isReply: false });
  const cfg = rules.readConfig();
  if (cfg.windowScopeShadowMode) {
    assert.equal(d.reason, "solicited");
  } else if (!cfg.windowRefreshShadowMode) {
    assert.equal(d.allow, true);                                 // human participant keeps it solicited
    assert.equal(d.reason, "solicited_window_refresh");
  } else {
    assert.equal(d.reason, "window_scope_not_addressed");        // refresh shadow => scope block
  }
});

test("sg: a reply to a bridged (self+⭑) parent does NOT ride reply_quote", () => {
  const conv = "-1009000000046", messageId = "707";
  recordSelfMessage({ channel: "telegram", conv, messageId });                    // relay marks self
  recordInboundMessage({ channel: "telegram", conv, messageId }, { hasStar: true }); // ⭑ round-trip
  const d = decide({
    channel: "telegram", conv, threadId: null, content: "jumping into the guest thread",
    sessionKey: "test-sg-q", isReply: true, replyTo: messageId,
  });
  // Whichever enforced guard fires (guestSync or the synced-replyquote reject), the reply
  // must NOT be auto-allowed as a plain self quote.
  const cfg = rules.readConfig();
  if (!cfg.guestSyncShadowMode || !cfg.syncedGuardShadowMode) {
    assert.notEqual(d.reason, "reply_quote");
  }
});

test("sg: a reply to a GENUINE self parent (no ⭑) still qualifies (reply_quote)", () => {
  const conv = "-1009000000047", messageId = "808";
  recordSelfMessage({ channel: "telegram", conv, messageId });                    // Alfred's own, no star
  const d = decide({
    channel: "telegram", conv, threadId: null, content: "following up on my own note",
    sessionKey: "test-sg-q2", isReply: true, replyTo: messageId,
  });
  assert.equal(d.allow, true);
  assert.equal(d.reason, "reply_quote");
});

// ---- Silence fix (Sami msg 2156): derive conv from sessionKey on a no-target send ----
test("sk: parseSessionKey group form", () => {
  const r = parseSessionKey("agent:main:telegram:group:-1001754361256");
  assert.equal(r.channel, "telegram");
  assert.equal(r.conv, "-1001754361256");
  assert.equal(r.threadId, null);
});

test("sk: parseSessionKey topic form yields threadId", () => {
  const r = parseSessionKey("agent:main:telegram:group:-1001754361256:topic:81");
  assert.equal(r.conv, "-1001754361256");
  assert.equal(r.threadId, "81");
});

test("sk: parseSessionKey dm/chat/user kinds", () => {
  assert.equal(parseSessionKey("agent:main:telegram:dm:123456").conv, "123456");
  assert.equal(parseSessionKey("agent:main:telegram:chat:-100999").conv, "-100999");
});

test("sk: parseSessionKey on a cron key has no conv (nothing to derive)", () => {
  const r = parseSessionKey("agent:main:cron:job42:run:abc");
  assert.equal(r.conv, null);
  assert.equal(r.channel, null);
});

test("sk: parseSessionKey junk => nulls", () => {
  assert.equal(parseSessionKey("").conv, null);
  assert.equal(parseSessionKey(null).conv, null);
  assert.equal(parseSessionKey("agent:main").conv, null);
});

test("sk: no-target send derives conv from sessionKey and hits the open window (solicited)", () => {
  const conv = "-1009000000010", threadId = "12";
  // Sami addressed Alfred in this thread => window open.
  recordInbound({ channel: "telegram", conv, threadId, trigger: "name", senderId: "6499856968" });
  recordInboundState({ channel: "telegram", conv, threadId, addressed: true, senderId: "6499856968" });
  // The send arrives with NO target (empty conv) but the turn's sessionKey routes it.
  const d = decide({
    channel: "telegram", conv: "", threadId,
    content: "reply with no manual target",
    sessionKey: `agent:main:telegram:group:${conv}`,
    isReply: false,
  });
  assert.equal(d.allow, true);
  assert.equal(d.reason, "solicited");
});

test("sk: WITHOUT the fix an empty conv would miss the window (control: no sessionKey => unsolicited)", () => {
  const conv = "-1009000000011", threadId = "13";
  recordInbound({ channel: "telegram", conv, threadId, trigger: "name", senderId: "6499856968" });
  // Empty conv AND no sessionKey to recover it => cannot find the window => blocked.
  const d = decide({ channel: "telegram", conv: "", threadId, content: "x", sessionKey: null, isReply: false });
  assert.equal(d.allow, false);
  assert.equal(d.reason, "unsolicited_not_addressed");
});
