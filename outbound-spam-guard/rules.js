import { readFileSync, writeFileSync, existsSync, appendFileSync, mkdirSync, renameSync } from "fs";
import { join } from "path";
import { pathToFileURL } from "url";
import { createHash } from "crypto";
import { DatabaseSync } from "node:sqlite";

// ============================================================
// Shared outbound-spam rules engine.
// Imported by BOTH real send paths:
//   - outbound-spam-guard/index.js  -> before_tool_call gate (MCP message sends)
//   - send-fallback/index.js        -> deliver() gate (plain-text Case-A relay)
// Node caches this module by absolute path, so the addressing state below is a
// single in-process singleton shared across both extensions.
//
// decide() NEVER throws. before_tool_call is fail-closed at the gateway, so any
// throw would block the send (silent-Alfred). Every path fails OPEN (allow).
// ============================================================

const HOME = process.env.HOME || "";
const DIR = join(HOME, "AlfredCode/Alfred-System", "extensions", "outbound-spam-guard");
const CONFIG_FILE = join(DIR, "config.json");

// 2026-11-13 (DRO "23g do it"): the guard's records live outside its program folder. The gateway treats every
// file in a plugin folder as program source, so a reload that read this folder while the guard appended to its
// 105 MB log failed with "Plugin source changed while preparing its reload" and raised a false "guards did not
// load" alarm. Records now live in ~/AlfredCode/Alfred-System/state/outbound-spam-guard.
//
// The move happens once, only in a gateway process that has just started: at that moment no older copy of this
// code is still writing the old files. Every other process (a one-off openclaw command, a hot reload, a script)
// only follows the ".migrated" marker, so it can never pull the records out from under a running gateway.
export const GUARD_DATA_FILES = [
  "guard-log.jsonl", "topicmap.json", "addressed.json", "inbound-state.json", "owner-addressed.json",
  "parent-map.json", "synced-threads.json", "originated-threads.json", "fsc-trigger.json", "autoruns.json",
  "auto-breadcrumb.json",
];
const MIGRATED_MARKER = ".migrated";
const BOOT_WINDOW_SECONDS = 180;
export function isFreshGatewayProcess(argv = process.argv, uptimeSeconds = process.uptime()) {
  return uptimeSeconds < BOOT_WINDOW_SECONDS && /openclaw[\\/]dist[\\/]index\.js gateway(\s|$)/.test(argv.join(" "));
}
/** Move the record files from the program folder to the data folder. All or nothing; never throws. */
export function migrateGuardData(fromDir, toDir, names = GUARD_DATA_FILES) {
  const moved = [];
  try {
    mkdirSync(toDir, { recursive: true, mode: 0o700 });
    if (existsSync(join(toDir, MIGRATED_MARKER))) return true;
    for (const name of names) {
      const from = join(fromDir, name), to = join(toDir, name);
      if (existsSync(to)) continue; // another worker of this same boot moved it first
      try { renameSync(from, to); moved.push(name); }
      catch (error) { if (error?.code !== "ENOENT") throw error; }
    }
    writeFileSync(join(toDir, MIGRATED_MARKER), new Date().toISOString(), "utf-8");
    return true;
  } catch {
    for (const name of moved) { try { renameSync(join(toDir, name), join(fromDir, name)); } catch { /* best effort */ } }
    return false;
  }
}
/** Where the records are read and written. Tests stay in the program folder unless SPAM_GUARD_DATA_DIR is set. */
export function resolveGuardDataDir({ programDir = DIR, home = HOME, env = process.env, freshGateway = isFreshGatewayProcess() } = {}) {
  if (env.SPAM_GUARD_DATA_DIR) return env.SPAM_GUARD_DATA_DIR;
  if (env.NODE_TEST_CONTEXT) return programDir;
  const dataDir = join(home, "AlfredCode/Alfred-System", "state", "outbound-spam-guard");
  if (existsSync(join(dataDir, MIGRATED_MARKER))) return dataDir;
  return freshGateway && migrateGuardData(programDir, dataDir) ? dataDir : programDir;
}
const DATA_DIR = resolveGuardDataDir();
// Log target (Sami msg 2175): a `node --test` run must NOT write decide()'s rows into
// the prod guard-log. Node's test runner sets NODE_TEST_CONTEXT, so under test we auto-
// route to a throwaway file; SPAM_GUARD_LOG can override either way.
const LOG_FILE =
  process.env.SPAM_GUARD_LOG ||
  (process.env.NODE_TEST_CONTEXT ? join(DATA_DIR, "guard-log.test.jsonl") : join(DATA_DIR, "guard-log.jsonl"));

const DEFAULT_CONFIG = {
  enabled: true,
  dryRun: true,
  windowMinutes: 15,
  rateLimitPerHour: 1,
  allowlistThreads: [],
  onlyChannels: ["telegram"],
  // Trigger-4 command tokens. Inbound alias/command text counts as addressed.
  // Keep aliases only here, reply/quote should continue to rely on core
  // implicitMention upstream rather than duplicating that logic in the guard.
  commandPrefixes: ["b", "bug", "bugs", "tdp", "rcr", "pay", "ng", "mg", "nw", "w"],
  // Topic-title exemption for expenses-like threads.
  expenseTopicRegex: "expense",
  // Standing allowlist for known threads/chats that may legitimately receive
  // outbound sends without a recent inbound mention.
  allowlistTopicNames: ["Expenses"],
  allowlistConversationIds: ["1078092674"],
  allowlistThreadKeys: [
    "telegram:-1004404212287:38"
  ],
  // FSC initiate exemption (DRO + Fiorella authorized 2026-09-14): explicitly-designated
  // FSC guest-synced threads Alfred MAY initiate a plain-text comment into so it relays
  // to the WALF guest. Scoped per-thread; every OTHER guest bridge stays protected by
  // rule (e). Reversible: empty this array. Checked BEFORE rule (e) / unsolicited gate.
  allowlistInitiateThreadKeys: [],
  // Alfred-originated guest threads (Fio 2026-10-12): when Alfred STARTED the conversation
  // in a thread (owner-ordered initiate, stamped in originated-threads.json), guest-bridge
  // replies there are his conversation, so he may answer/continue it instead of hitting
  // guest_sync_reply / guest_sync_initiate. Leniency: code default false, config enables.
  originatedGuestReplyAllow: false,
  originatedTtlDays: 7,
  // agent_turn_prepare ctx.trigger values that mark a send as legit automation.
  automationTriggers: ["cron", "heartbeat"],
  // Rule 8 (guest-sync reply): when a reply-quote's PARENT carries the ⭑ WA-sync
  // marker and was not addressed to Alfred, the parent is human<->guest bridge
  // traffic, so Alfred jumping in is unsolicited. shadow=true logs the detection
  // but still allows (verify zero false hits on legit Darren replies before flip).
  // HARDENING (2026-07-12): default is ENFORCE (false). A shadow flag ABSENT from
  // config.json must never silently un-seal a rule — missing key => enforcing.
  guestSyncShadowMode: true,
  // Command window fix: a text command (bug/b/ng/...) runs in the prod bot; it must
  // NOT open an AI-chat window for Alfred, and a quote-reply to a command message
  // is not "solicited" either. shadow=true logs the would-block but still allows,
  // so we verify no legit send regresses before enforcing.
  commandWindowShadowMode: false,
  // Rule (c) one-message-not-rapid-fire: the 2nd+ message(action=send) in a single
  // agent turn is rapid-fire. shadow=true logs the would-block but still allows.
  // RISK: the "reply to EACH message separately" HARD rule means multi-send is
  // sometimes legit, so watch shadow data before enforcing (Sami: flip on clean data).
  rapidFireShadowMode: false,
  // Rule (e) never-initiate-into-guest-synced-thread: a NON-reply (initiating) send
  // into a thread that has recent ⭑ WA-sync history is Alfred barging into a
  // human<->guest bridge. shadow=true logs the would-block but still allows.
  // Allowed anyway: automation (crons), a name-address window, or a DM.
  guestInitiateShadowMode: false,
  // Rule g (window-scope, free half): the 15-min solicited window is addresser-
  // scoped. A follow-up send inside it stays "solicited" ONLY if the LATEST inbound
  // either itself addressed Alfred (wasMentioned) or came from the same person who
  // opened the window (continuing that exchange). Otherwise Alfred is jumping into a
  // conversation the window happens to still be open on. shadow=true logs
  // windowscope_detect and still allows; flip to false to block. Free half only:
  // reply-to-someone-else needs the core reply-author passthrough (not built here).
  windowScopeShadowMode: false,
  // Cause-3 window-refresh leniency (Sami msg 2171, 2026-07-16): a LIVE back-and-forth
  // should not need a re-@mention. Inside an already-open window, the addresser-scope
  // rule above blocks a reply when the latest inbound came from a DIFFERENT participant
  // who did not literally re-address Alfred (e.g. Sami opens the window, then DRO chimes
  // "Same for me" — window_scope_not_addressed suppresses Alfred's reply to DRO). This
  // relaxes that: any ACTIVE participant posting into the open window keeps it solicited
  // (group-scoped for the life of the exchange, not addresser-scoped). Reply-to-Alfred's-
  // own-message is already covered by the reply-quote self path. shadow=true logs
  // window_refresh_detect with the would-allow and NEVER changes the verdict; flip to
  // false to enforce the leniency (allow). Ships shadow-first so we watch real rows on a
  // back-and-forth before flipping. Absent/non-boolean key defaults to shadow (true) —
  // a leniency must never silently auto-enable and widen what passes.
  windowRefreshShadowMode: true,
  // reply-quote scope: a quote-reply only auto-allows when the parent map confirms
  // the quoted message is Alfred's OWN send OR carries an Alfred trigger (addressed
  // /command). An unknown or human<->human parent falls through to the normal gate
  // instead of default-allowing on the mere presence of a quote. shadow=true logs
  // replyquote_scope_detect and still allows the old way; flip false to enforce.
  replyQuoteScopeShadowMode: false,
  // Fix #2 (2026-07-12): conv-level standing allowlist must NOT short-circuit the
  // addressed gate. When enforced, a standing-allowlisted conv only EXEMPTS the rate
  // cap — all addressed/window/rapid-fire checks still run, and a would-be unsolicited
  // send becomes a rate-capped allow instead of an unconditional allow. Rolled out
  // shadow-first (config.json sets this true) so we watch before enforcing; per the
  // hardening above, if the key is ever absent it defaults to ENFORCE (false).
  standingScopeShadowMode: false,
  // Star-parent scope (Sami root cause 2026-07-12): bridged guest messages post from
  // Alfred's OWN account as "Name: ... ⭑", so their parent record is self:true with no
  // hasStar and the ⭑ survives only in the reply's echoed quoteText. A human replying
  // to such a guest line then rides replyQuoteQualifies(self)=true and Alfred jumps in.
  // Fix: a ⭑ in quoteText marks the parent a GUEST message regardless of sender account
  // — a reply to it never addresses Alfred. Rolled out shadow-first (config.json true);
  // per the hardening above, if the key is absent it defaults to ENFORCE (false).
  starParentScopeShadowMode: false,
  // Announce-gate (Sami msg 2029, 2026-07-13): the cron-announce / direct-cron delivery
  // path (dispatchCronDelivery -> deliverOutboundPayloads) does NOT cross the
  // before_tool_call MCP gate nor the send-fallback agent_end gate, so it was an UNGATED
  // outbound channel — the exact hole an agent-created one-shot `--announce` cron used to
  // bypass an in-band block. A message_sending hook (index.js HOOK 4) now runs decide()
  // on that path. shadow=true logs announce_gate_detect + the would-verdict and NEVER
  // cancels; flip to false to actually cancel a blocked announce. Per the hardening
  // above, an absent/non-boolean key defaults to ENFORCE (false). Shipped shadow-first
  // (config.json true) because the message_sending event lacks sessionKey (automation
  // cannot resolve) and threadId (thread-scoped allowlists cannot match) — see
  // PENDING-announce-gate.patch for the core-plumbing follow-up.
  announceGateShadowMode: false,
  // Announce-gate v2 breadcrumb TTL (Sami msg 2036, 2026-07-13): Sami approved the
  // EXTENSION-ONLY path (no core edits). Because message_sending has no sessionKey,
  // agent_turn_prepare (which DOES see ctx.trigger=cron/heartbeat) drops a time-stamped
  // automation breadcrumb; the message_sending hook treats a delivery within this TTL as
  // legit automation ("automation" reason) and lets it pass — everything else is judged
  // by decide(). This is the coarse, time-based crumb Sami named: its known risk is the
  // "staleness edge" — a NON-cron send that happens inside the window is wrongly labeled
  // automation. 30s keeps the window tight (a cron's prepare->deliver gap is sub-second)
  // while surviving cross-worker jitter. Watched in shadow before flipping to enforce.
  announceBreadcrumbTtlMs: 30000,
  // Reply-to-Alfred re-address (Sami msg 2194, 2026-07-16): the addressed-window is
  // addresser-scoped with a 15-min TTL. A human who REPLIES to one of Alfred's own
  // messages after that window expired (Darren's Airwallex "Who flagged crypto exposure"
  // landed 4m50s past expiry) is genuinely addressing Alfred, but a bare reply carries no
  // literal name/@mention, so wasMentioned=false and NO window opens — the follow-up send
  // is falsely blocked unsolicited_not_addressed. When enabled, the inbound hook opens a
  // FRESH window (regardless of the prior window's expiry) on a reply whose target is an
  // Alfred message. Leniency: default false = SHADOW (detect + log only, do NOT open),
  // flip true to enforce once a real replytoself_detect row confirms the field/self-id.
  replyToSelfOpensWindow: false,
  // Alfred's own account id(s). A reply whose target author is in this list is a
  // reply-to-Alfred even when message_sent never captured the parent (MCP-tool sends emit
  // before_tool_call pre-send with no id, so self-capture misses them — that is exactly
  // why the Airwallex parent was unknown). Empty until a replytoself_detect / reply_meta
  // shadow row hands us the real replyToSenderId from live traffic; then we populate + flip.
  selfSenderIds: [],
  // Owner WhatsApp E164s whose bridged ⭑ lines should count as owners, not guests.
  // Restriction stays opt-in: only explicitly verified numbers can bypass guest_sync_reply.
  ownerBridgeSenderE164s: [],
  // Forum-thread human reply-quote scope (Roberto Arata silence, 2026-07-24): a plain
  // reply-quote to a HUMAN parent inside a forum topic is a genuine directed answer,
  // even when the parent was not addressed to Alfred. Keep narrow: topic/thread only,
  // parent must be known, non-self, non-command, non-guest-sync, non-synthetic.
  forumHumanReplyQuoteOpensWindow: false,
  // Rapid-fire distinct-reply exemption (Sami msg 2215, 2026-07-16, TIGHT SCOPE). The
  // "reply to EACH message separately" HARD rule needs multi-send in one turn, which rule
  // (c) rapid-fire otherwise blocks. Exempt a 2nd+ send from rapid-fire ONLY when it is a
  // reply-quote (replyTo present) targeting a DISTINCT parent id NOT already replied to
  // this turn, and only while the running send count stays within rapidFireExemptCap.
  // Non-reply sends and duplicate-parent sends still hit rapid-fire; the (cap+1)th send is
  // blocked even if it is a distinct reply. Leniency: this WIDENS what passes, so it is
  // shadow-first — when true, log rapidfire_exempt_detect and do NOT actually exempt
  // (normal rapid-fire still enforces the block); flip false to apply the exemption.
  // Absent/non-boolean resolves to SHADOW (true) — a leniency must never silently enable.
  rapidFireExemptShadowMode: true,
  // Max total sends allowed per turn via the exemption above (Sami: cap at 5).
  rapidFireExemptCap: 5,
  // Synced/self guard (Sami msg 2273, 2026-07-17): the window-refresh flip trusts ANY
  // identifiable participant to refresh an open window, and reply-quote trusts a parent
  // that is Alfred's own send. Both wrongly count Alfred's OWN bridged traffic as a real
  // participant: (1) a WA-synced guest line round-trips as an inbound carrying the ⭑
  // marker (confirmed live: "...— Alfred ⭑" reappeared as message_received), so guest
  // chatter would refresh Alfred's window; (2) the relay path marks that same bridged
  // line self:true (recordSelfMessage), so a reply to a guest rides replyQuoteQualifies
  // (self). This guard stamps synced/self on the inbound state + parent map and REJECTS a
  // stamped latest from refreshing (synced_refresh_rejected) and a stamped parent from
  // qualifying a quote (synced_replyquote_rejected). Restriction, but rolled out SHADOW-
  // FIRST per Sami so we watch what it would kill before enforcing: true = log the would-
  // reject and DO NOT change the verdict; flip false to enforce. Absent/non-boolean
  // resolves to SHADOW (true) during this watch window (see hardening note below).
  syncedGuardShadowMode: true,
};

// ⭑ U+2B51 BLACK SMALL STAR — the exact marker alfred4-code appends in
// api/receive_message/message_delivery.py deliver_text (default emoji="⭑").
// Match this exact codepoint only, never a lookalike (U+2605 ★ / U+2606 ☆ etc).
const GUEST_SYNC_MARKER = "⭑";
export function hasGuestSyncMarker(content) {
  return String(content ?? "").includes(GUEST_SYNC_MARKER);
}

// Machine-readable invisible sync sentinel (Sami msg 2285). The prod relay
// (alfred4-code message_delivery.py:320) appends this exact 4-codepoint zero-width
// sequence to every bridged line so the guard can detect a sync WITHOUT matching a
// visible glyph — glyphs change (⭑ -> 📲/📱 already broke the old matcher). Keep these
// codepoints and their order byte-identical to the prod SYNC_SENTINEL. U+200D is
// deliberately excluded because it collides with emoji ZWJ sequences.
//   U+2060 WORD JOINER, U+200B ZERO WIDTH SPACE, U+200C ZERO WIDTH NON-JOINER, U+2060 WORD JOINER
const SYNC_SENTINEL = "\u2060\u200b\u200c\u2060";
// Legacy visible sync glyphs kept so pre-sentinel bridged messages stay covered:
//   ⭑ U+2B51 (legacy), 📲 U+1F4F2 outbound, 📱 U+1F4F1 inbound (sync_star_service.py).
const SYNC_GLYPHS = [GUEST_SYNC_MARKER, "📲", "📱"];
// Widened sync detector: sentinel OR any legacy glyph. Wired ONLY into the SHADOW
// synced-guard stamp/detection paths (syncedGuardShadowMode=true). The enforced
// star_parent_scope / guest_sync blocks stay on hasGuestSyncMarker (⭑-only) until a
// clean shadow run justifies widening them — silently widening a live block is the
// exact failure mode Sami flagged in 2283.
export function hasSyncSignal(content) {
  const s = String(content ?? "");
  if (s.includes(SYNC_SENTINEL)) return true;
  for (const g of SYNC_GLYPHS) if (s.includes(g)) return true;
  return false;
}

export function readConfig() {
  let cfg = { ...DEFAULT_CONFIG };
  if (existsSync(CONFIG_FILE)) {
    try { cfg = { ...cfg, ...JSON.parse(readFileSync(CONFIG_FILE, "utf-8")) }; }
    catch (e) { console.error("[spam-rules] bad config.json:", e?.message); }
  }
  if (!Array.isArray(cfg.allowlistThreads)) cfg.allowlistThreads = [];
  if (!Array.isArray(cfg.onlyChannels)) cfg.onlyChannels = [];
  if (!Array.isArray(cfg.commandPrefixes)) cfg.commandPrefixes = [];
  if (!Array.isArray(cfg.automationTriggers)) cfg.automationTriggers = [];
  if (!Array.isArray(cfg.allowlistTopicNames)) cfg.allowlistTopicNames = [];
  if (!Array.isArray(cfg.allowlistConversationIds)) cfg.allowlistConversationIds = [];
  if (!Array.isArray(cfg.allowlistThreadKeys)) cfg.allowlistThreadKeys = [];
  if (!Array.isArray(cfg.allowlistInitiateThreadKeys)) cfg.allowlistInitiateThreadKeys = [];
  // HARDENING (2026-07-12): a shadow flag that is absent or non-boolean in config.json
  // resolves to ENFORCE (false), never shadow. A missing key must not silently un-seal.
  if (typeof cfg.guestSyncShadowMode !== "boolean") cfg.guestSyncShadowMode = false;
  if (typeof cfg.commandWindowShadowMode !== "boolean") cfg.commandWindowShadowMode = false;
  if (typeof cfg.rapidFireShadowMode !== "boolean") cfg.rapidFireShadowMode = false;
  if (typeof cfg.guestInitiateShadowMode !== "boolean") cfg.guestInitiateShadowMode = false;
  if (typeof cfg.windowScopeShadowMode !== "boolean") cfg.windowScopeShadowMode = false;
  // Leniency flag: absent/non-boolean resolves to SHADOW (true). A leniency widens what
  // passes, so its safe default is OFF-behavior (shadow logs only), the inverse of the
  // seal flags above which safe-default to ENFORCE.
  if (typeof cfg.windowRefreshShadowMode !== "boolean") cfg.windowRefreshShadowMode = true;
  if (typeof cfg.replyQuoteScopeShadowMode !== "boolean") cfg.replyQuoteScopeShadowMode = false;
  if (typeof cfg.standingScopeShadowMode !== "boolean") cfg.standingScopeShadowMode = false;
  if (typeof cfg.starParentScopeShadowMode !== "boolean") cfg.starParentScopeShadowMode = false;
  if (typeof cfg.announceGateShadowMode !== "boolean") cfg.announceGateShadowMode = false;
  // Announce-gate v2 breadcrumb TTL: a non-number/absent value falls back to 30s. A
  // non-positive value would make EVERY delivery non-automation (crumb never fresh),
  // which fails safe toward judging, not toward allowing.
  if (typeof cfg.announceBreadcrumbTtlMs !== "number" || !Number.isFinite(cfg.announceBreadcrumbTtlMs)) cfg.announceBreadcrumbTtlMs = 30000;
  // Leniency flag: absent/non-boolean resolves to SHADOW (false = detect only, never opens
  // a window on its own). A leniency must never silently auto-enable.
  if (typeof cfg.replyToSelfOpensWindow !== "boolean") cfg.replyToSelfOpensWindow = false;
  if (!Array.isArray(cfg.selfSenderIds)) cfg.selfSenderIds = [];
  if (typeof cfg.forumHumanReplyQuoteOpensWindow !== "boolean") cfg.forumHumanReplyQuoteOpensWindow = false;
  // Synced/self guard: a RESTRICTION, but intentionally shadow-first during Sami's watch
  // window (msg 2273) — absent/non-boolean resolves to SHADOW (true) so a missing key
  // cannot silently start killing refreshes/quotes before we have shadow rows. Flip to
  // false in config.json to enforce once synced_refresh_rejected / synced_replyquote_
  // rejected rows confirm it only kills real bridged traffic.
  if (typeof cfg.syncedGuardShadowMode !== "boolean") cfg.syncedGuardShadowMode = true;
  // Leniency flag (Sami msg 2215, 2026-07-16): distinct-reply exemption to rapid-fire.
  // Absent/non-boolean resolves to SHADOW (true = detect only, never widens what passes
  // on its own). A leniency must never silently auto-enable.
  if (typeof cfg.rapidFireExemptShadowMode !== "boolean") cfg.rapidFireExemptShadowMode = true;
  // Exemption cap: absent/non-number/<1 falls back to 5 (Sami's tight scope). Guards the
  // exemption so a runaway reply-fan-out still hits rapid-fire past the cap.
  if (typeof cfg.rapidFireExemptCap !== "number" || !Number.isFinite(cfg.rapidFireExemptCap) || cfg.rapidFireExemptCap < 1) cfg.rapidFireExemptCap = 5;
  // Owner-addressed window (Sami msg 2364): the sender ids that count as an OWNER
  // address (Darren/Fio/Sami). An owner @mention or direct reply-to-Alfred opens a
  // conv-level, threadId-agnostic window so the follow-up send is judged solicited even
  // when the threadKey split (inbound thr=null vs send thr=1) hides the normal window.
  // Absent/non-array => empty (the window can never fire), which is the safe default.
  if (!Array.isArray(cfg.ownerSenderIds)) cfg.ownerSenderIds = [];
  if (!Array.isArray(cfg.ownerBridgeSenderE164s)) cfg.ownerBridgeSenderE164s = [];
  // Enforce flag for that window. This is the fix Sami ORDERED live (msg 2364), but the
  // code default stays SHADOW (true) per convention so a missing key can never silently
  // widen what passes; config.json sets it false to enforce, and the flip is auditable.
  if (typeof cfg.ownerAddressedShadowMode !== "boolean") cfg.ownerAddressedShadowMode = true;
  if (typeof cfg.originatedGuestReplyAllow !== "boolean") cfg.originatedGuestReplyAllow = false;
  if (typeof cfg.originatedTtlDays !== "number" || !Number.isFinite(cfg.originatedTtlDays) || cfg.originatedTtlDays <= 0) cfg.originatedTtlDays = 7;
  return cfg;
}

export function logLine(obj) {
  try { appendFileSync(LOG_FILE, JSON.stringify({ t: new Date().toISOString(), ...obj }) + "\n", "utf-8"); }
  catch { /* best effort */ }
}

// Canonical conv normalization (Sami msg 2585, 2026-07-28). ROOT CAUSE of the persistent
// decide_key hasMatch:false: the receive-side conversationId carries a ":topic:<n>" infix
// ("-100...:topic:81") while the send-side bare target ("-100...") does not, so store and
// lookup produced different keys and the solicited window never matched (it limped along on
// the owner-addressed / allowlist fallback instead of a clean key match). parseTarget already
// stripped the infix, but ONLY for callers that route conv through it. Put the strip HERE, at
// the one key-derivation chokepoint every store and lookup path shares, so the two sides can
// NEVER diverge regardless of how conv arrived. Canonical form WINS = infix STRIPPED; the
// topic is carried by threadId, never by conv (keeping it would double-encode the topic).
export function normalizeConv(conv) {
  return String(conv ?? "").replace(/:topic:\d+$/i, "");
}
export function threadKey(channel, conv, thread) {
  return `${String(channel ?? "")}:${normalizeConv(conv)}:${String(thread ?? "")}`;
}

export function parseTarget(target) {
  const s = String(target ?? "");
  const i = s.indexOf(":");
  let channel, conv;
  if (i > 0) { channel = s.slice(0, i); conv = s.slice(i + 1); }
  else { channel = "telegram"; conv = s; }
  // Forum-topic normalization (Sami msg 978, 2026-07-28). The receive-side
  // conversationId carries a ":topic:<n>" infix ("-100...:topic:14533") that the
  // send-side bare target ("-100...") lacks. Splitting on the first colon only left
  // that infix inside conv, so ownerConvKey/threadKey and every conv-keyed window
  // split across the two sides and never matched — blocking EVERY owner reply in a
  // forum topic (unsolicited_not_addressed). The topic is carried by threadId, not
  // conv, so strip it here so both sides produce an identical conv.
  // Recover the topic id at this ONE parse chokepoint BEFORE stripping and return it,
  // so a send-side caller that arrives without a separate threadId (message_sending
  // passes threadId:undefined, Sami msg 2599) gets the topic from here instead of
  // building its own key. Every send caller routes conv through parseTarget, so this
  // is the single place the topic can be re-attached; conv stays infix-stripped.
  const tm = /:topic:(\d+)$/i.exec(conv);
  const threadId = tm ? tm[1] : null;
  conv = conv.replace(/:topic:\d+$/i, "");
  return { channel, conv, threadId };
}

// Silence fix (Sami msg 2156): a message-tool send with NO explicit target arrives
// at the gate with an empty conv (parseTarget("").conv === ""), so every conv-keyed
// check — window lookup, rate cap, standing allowlist, DM/expense/synced — misses and
// a genuinely solicited reply is falsely judged unsolicited. The turn's sessionKey
// still carries the routing, so derive channel/conv/threadId from it as a fallback.
// Forms seen live: "agent:main:telegram:group:-1001754361256" and the topic variant
// "...:group:-1001754361256:topic:81" (also dm/chat/user kinds). Returns nulls when it
// cannot parse — the caller only uses this when the primary target is empty.
export function parseSessionKey(sessionKey) {
  const empty = { channel: null, conv: null, threadId: null };
  const parts = String(sessionKey ?? "").split(":");
  if (parts.length < 2) return empty;
  // Locate the channel segment; sessionKeys are "agent:main:<channel>:...". A cron key
  // ("agent:main:cron:<jobId>:run:<runId>") has no telegram segment => no conv to derive.
  const chIdx = parts.indexOf("telegram");
  if (chIdx < 0) return empty;
  const channel = "telegram";
  let rest = parts.slice(chIdx + 1);
  // Skip a leading kind token (group/dm/chat/user/channel/supergroup); the next token is conv.
  const KINDS = new Set(["group", "supergroup", "dm", "chat", "user", "channel", "private"]);
  if (rest.length && KINDS.has(rest[0])) rest = rest.slice(1);
  if (!rest.length || rest[0] === "") return empty;
  const conv = rest[0];
  let threadId = null;
  const tIdx = rest.indexOf("topic");
  if (tIdx >= 0 && rest[tIdx + 1] != null && rest[tIdx + 1] !== "") threadId = rest[tIdx + 1];
  return { channel, conv, threadId };
}

// Trigger 1-3: whole-word @alfred4bot / Alf / Alfred (NOT "Alfredo"/"half").
const ADDRESS_RE = /@alfred4bot\b|(^|[^\p{L}])(alf|alfred)([^\p{L}]|$)/iu;
export function detectAddressed(content) {
  try { return ADDRESS_RE.test(String(content ?? "")); } catch { return false; }
}

// A conversation id that is NOT a negative "-100..." group is a 1:1 DM
// (trigger 8: DM chat ids are the user's positive id).
export function isDm(conv) {
  const s = String(conv ?? "").trim();
  return s.length > 0 && !s.startsWith("-");
}

// Trigger 9: topic title matches the expense regex (case-insensitive).
export function isExpenseTopic(topicName, cfg) {
  const re = String(cfg?.expenseTopicRegex || "").trim();
  if (!re || !topicName) return false;
  try { return new RegExp(re, "i").test(String(topicName)); } catch { return false; }
}

export function isStandingAllowlisted({ conv, threadId, topicName }, cfg) {
  const key = threadKey("telegram", conv, threadId);
  if (cfg?.allowlistThreadKeys?.includes(key)) return true;
  if (cfg?.allowlistConversationIds?.includes(String(conv))) return true;
  if (topicName && cfg?.allowlistTopicNames?.some((n) => String(n).toLowerCase() === String(topicName).toLowerCase())) return true;
  return false;
}

// Trigger 4: inbound text starts with a known command token (whole word).
export function isCommand(content, cfg) {
  const words = (cfg?.commandPrefixes || []).map((w) => String(w).toLowerCase()).filter(Boolean);
  if (!words.length) return false;
  const first = String(content ?? "").trim().toLowerCase().split(/[\s\n]+/)[0] || "";
  return words.includes(first);
}

// Owner host command (#482A, 2026-11-06): an owner's slash command (/new, /reset,
// /status ...) or the plain "New Session" reset phrase is answered by the OpenClaw
// host itself ("✅ New session started."), so it addresses Alfred. Owner-only: a
// guest or stranger typing "/new" still opens no window.
const HOST_COMMAND_RE = /^\s*(?:\/[a-z][\w-]*(?:@\w+)?(?:\s|$)|new session\s*$)/i;
export function isOwnerHostCommand(content, senderId, cfg) {
  return isOwnerSender(cfg, senderId) && HOST_COMMAND_RE.test(String(content ?? ""));
}

// Full inbound-side trigger check. Returns the FIRST matching trigger reason, or
// null if none (=> that inbound does not address Alfred). Triggers 5
// (quote-reply-to-Alfred) and button-tap are NOT decidable here: reply/quote
// context is not exposed on the message_received hook, and inline-button taps do
// not reach plugin hooks (they are handled by the alfred4-code bot, which bypasses
// this guard entirely). Both are reported as gaps rather than faked.
export function detectTrigger({ content, conv, topicName, senderId }, cfg = readConfig()) {
  try {
    if (detectAddressed(content)) return "name";
    if (isOwnerHostCommand(content, senderId, cfg)) return "host_command";
    if (isCommand(content, cfg)) return "command";
    if (isExpenseTopic(topicName, cfg)) return "expense_topic";
    if (isDm(conv)) return "dm";
    return null;
  } catch { return null; }
}

// The alias is an owner instruction on this exact native Telegram message.
// Public message_received omits forward/source facts, so it cannot grant this proof.
export function nativeOwnerRequestDispatch(event, cfg = readConfig(), aliasOnly = false) {
  const native = event?.ctx;
  if (!native || typeof native !== "object" || event.isTailDispatch === true ||
      native.InboundAccessAuthorized !== true || native.InternalTurnSource !== undefined ||
      native.InboundEventKind === "room_event" ||
      ["inter_session", "internal_system"].includes(native.InputProvenance?.kind)) return null;
  if ((native.OriginatingChannel ?? native.Surface ?? native.Provider) !== "telegram" ||
      native.AccountId !== "default" || (event.originatingChannel && event.originatingChannel !== "telegram") ||
      (event.originatingAccountId && event.originatingAccountId !== native.AccountId)) return null;
  const senderId = String(native.SenderId ?? "");
  if (!["1078092674", "6623841750"].includes(senderId) || !isOwnerSender(cfg, senderId) ||
      native.SenderIsBot === true || native.IsBot === true) return null;
  const match = /^agent:[^:]+:telegram:group:(-\d+)(?::topic:(\d+))?$/.exec(String(native.SessionKey ?? ""));
  if (!match || (event.sessionKey && event.sessionKey !== native.SessionKey)) return null;
  const [, conv, topic = ""] = match;
  for (const thread of [native.MessageThreadId, event.originatingThreadId]) {
    if (thread != null && String(thread) !== topic) return null;
  }
  const route = event.originatingTo ?? native.OriginatingTo;
  if (route != null) {
    const target = /^(?:telegram:)?(?:group:)?(-\d+)(?::(?:topic:)?(\d+))?$/.exec(String(route));
    if (!target || target[1] !== conv || (target[2] !== undefined && target[2] !== topic)) return null;
  }
  if (event.sendPolicy === "deny" || event.suppressReplyLifecycle === true ||
      (event.suppressUserDelivery === true && event.sourceReplyDeliveryMode !== "message_tool_only")) return null;
  // Forward metadata belongs to the current message. ReplyTo* fields remain evidence only.
  if (Object.keys(native).some(key => key.startsWith("Forwarded") && native[key] != null) ||
      native.forward_origin != null || native.forward_from != null || native.forward_date != null) return null;
  const content = [native.BodyForCommands, native.RawBody, native.Body].find(value => typeof value === "string" && value.trim()) ?? "";
  const alias = /^\s*(?:codex|claude(?:\s+code)?|cld)(?=$|[^\p{L}\p{N}_])/iu.test(content);
  const nativeAddressed = native.WasMentioned === true || native.ExplicitlyMentionedBot === true || native.ImplicitMentionKinds?.includes("reply_to_bot");
  if (!(alias || !aliasOnly && nativeAddressed) || hasSyncSignal(content) || looksLikeMirroredHelperInbound(content)) return null;
  const messageId = native.MessageSidFull ?? native.MessageSid;
  if (typeof messageId !== "string" || !/^\d+$/.test(messageId)) return null;
  return { channel: "telegram", conv, threadId: topic || undefined, messageId, senderId,
    ownerRequest: { accountId: "default", senderId, sessionKey: native.SessionKey, threadId: topic, messageId } };
}
export function ownerCodexAliasDispatch(event, cfg = readConfig()) {
  return nativeOwnerRequestDispatch(event, cfg, true);
}

// Scope only the bridge's fixed queue card, with independently recorded native
// owner authority for this exact source. All other bodies keep global hash dedup.
export function ownerQueueCardDedupContent({ channel, conv, threadId, content, replyToId, accountId }) {
  if (channel !== "telegram" || accountId !== "default" || typeof content !== "string") return content;
  const card = /^Currently ([1-9]\d*)(st|nd|rd|th) in Queue #T(\d{2,})$/.exec(content);
  if (!card) return content;
  const position = Number(card[1]), subject = Number(card[3]);
  if (!Number.isSafeInteger(position) || !Number.isSafeInteger(subject) || subject < 1 || String(subject).padStart(2, "0") !== card[3]) return content;
  const mod = position % 100;
  const suffix = mod >= 11 && mod <= 13 ? "th" : ({1:"st",2:"nd",3:"rd"}[position % 10] ?? "th");
  if (card[2] !== suffix) return content;
  const id = String(replyToId ?? "");
  if (!/^\d+$/.test(id)) return content;
  const parent = lookupParent(channel, conv, id);
  const proof = parent?.ownerRequest;
  if (!parent?.addressed || !proof || proof.accountId !== accountId || proof.messageId !== id ||
      !["1078092674", "6623841750"].includes(proof.senderId) || String(proof.threadId ?? "") !== String(threadId ?? "")) return content;
  const route = /^agent:[^:]+:telegram:group:(-\d+)(?::topic:(\d+))?$/.exec(String(proof.sessionKey ?? ""));
  if (!route || route[1] !== conv || String(route[2] ?? "") !== String(threadId ?? "")) return content;
  return `${content}\0owner-request:${id}`;
}

// "Directed at Alfred" in the reply sense = a NAME/command trigger only. This is
// intentionally narrower than detectTrigger (which also counts dm/expense-topic):
// a message in a bridged guest topic that merely sits in an expense topic is NOT
// "addressed to Alfred". Used to tag a parent message for the guest-sync check.
export function isAddressedToAlfred(content, cfg = readConfig(), senderId = null) {
  try { return detectAddressed(content) || isCommand(content, cfg) || isOwnerHostCommand(content, senderId, cfg); } catch { return false; }
}

// Fix A (Sami msg 2325): the safety NET behind Fix B. B structurally stops the
// send-fallback relay from ever carrying trailing narration; A is a content gate
// on decide() so that if hold/observer narration still reaches an outbound send by
// ANY path (e.g. an explicit message() tool call whose body is private reasoning),
// the guard can suppress it. Ships SHADOW-first (holdNarrationShadowMode:true):
// logs hold_narration_detect and does NOT change the verdict; flip the flag to
// enforce only after a daily review shows zero false catches.
//
// Precision-biased on purpose: anchored to the observer/hold narration class that
// the first-person self-silence matchers in send-fallback/core.js MISS — the
// 2026-07-18 leak led with a bare status word ("Holding.") then narrated a THIRD
// party's conversation ("That's Sami and DRO discussing..."). A genuine reply is
// not written this way, so this errs toward never suppressing a real answer.
// Split 2026-09-13 (silence-audit follow-up): the 2026-07-18 leak signature was
// pattern 1 ("Holding.") AND pattern 3 ("that's X and Y discussing") together.
// Patterns 4-8 (plus 2) proved to be false-positive-heavy on real status posts
// (Sep 7 "Built" build report, Sep 9 "Live on Prod" deploy confirmation both got
// blocked). Enforce only 1+3; keep 2, 4-8 as shadow detectors so we still see them
// in the log under a distinct event and can graduate individually if they earn it.
const HOLD_NARRATION_ENFORCE_PATTERNS = [
  /^\s*holding\s*(?:[.,:;!?]|$)/i,                                    // P1: bare "Holding." status word (the exact leak)
  /\bthat'?s\s+(?:\w+\s+)?(?:and|&|,)\s+\w+\s+(?:discussing|talking|chatting|debating|sorting)\b/i, // P3: "that's X and Y discussing..."
];
const HOLD_NARRATION_SHADOW_PATTERNS = [
  /^\s*(?:staying|remaining|keeping|going)\s+(?:quiet|silent|dark)\b/i, // P2
  /\bhuman[-\s]?to[-\s]?human\b/i,                                     // P4
  /\bnot\s+(?:addressed|directed|meant)\s+(?:to|for|at)\s+me\b/i,      // P5
  /\bnot\s+my\s+(?:turn|place|conversation|call)\b/i,                  // P6
  /\b(?:i'?m|i\s+am)\s+(?:just\s+)?(?:holding|observing|watching|listening|standing\s+by)\b/i, // P7
  /\bletting\s+(?:them|him|her|the\s+\w+)\s+(?:talk|discuss|sort|handle|work)\b/i,             // P8
];
// Retained for callers/tests that used the combined predicate.
const HOLD_NARRATION_PATTERNS = [...HOLD_NARRATION_ENFORCE_PATTERNS, ...HOLD_NARRATION_SHADOW_PATTERNS];

export function looksLikeHoldNarration(content) {
  const t = String(content ?? "").trim();
  if (!t) return false;
  try { return HOLD_NARRATION_ENFORCE_PATTERNS.some((re) => re.test(t)); } catch { return false; }
}

export function looksLikeHoldNarrationShadow(content) {
  const t = String(content ?? "").trim();
  if (!t) return false;
  try { return HOLD_NARRATION_SHADOW_PATTERNS.some((re) => re.test(t)); } catch { return false; }
}

// Patch A (2026-07-24): block the short robotic helper/status fragments that leaked
// into chat during button-helper floods. Keep this STRICTLY narrower than Alfred's
// normal numbered replies: only terse 2-line helper cards with specific all-caps
// status headers and helper-style second lines match.
const HELPER_STATUS_PATTERNS = [
  /^\s*1\.\s*\*\*(YES|BUG|TASK|CHECKED|911|FOUND|RIGHT)\*\*\s*2\.\s*@(?:DRO|hintxorg)\s+(?:\d+\b.*|Bug\.?|Spam\.?|Speaking\.?|Reply\.?|this is a Quote bug\.?|is already deleted\.?|is `#\d+.*)\s*$/is,
];
export function looksLikeHelperStatusLeak(content) {
  const t = String(content ?? "").trim();
  if (!t) return false;
  try { return HELPER_STATUS_PATTERNS.some((re) => re.test(t)); } catch { return false; }
}

// Patch C (2026-09-19): block raw provider/runtime error messages from leaking into
// user chats. These are internal plumbing text (model fallback notices, quota
// exhaustion, subscription-limit errors) that end users should never see.
// agents.defaults.verboseDefault="off" already suppresses the verbose-gated
// notices (↪️ Model Fallback:) but the raw provider-error path from
// dist/provider-*.js is NOT verbose-gated, so this is the second net.
const PROVIDER_ERROR_PATTERNS = [
  /^\s*↪️\s*Model Fallback:/i,
  /^\s*↪️\s*Model Fallback cleared:/i,
  /You've reached your Codex subscription usage limit/i,
  /You have reached your Codex subscription usage limit/i,
  /Codex usage limit reached/i,
  /You've reached your usage limit for/i,
  // 2026-09-22 alfredo: compaction/billing text was leaking into 17 chats via
  // guest-sync. Source (agent-runner) silences the first; these are the belt.
  /Auto-compaction could not recover this turn/i,
  /API provider returned a billing error/i,
];
// 11h (DRO 2026-10-28, approved wording): a turn that crashed because its history could not be shrunk
// shows this one plain reason instead of the raw runtime error or nothing.
export const CRASH_REASON_TEXT = "⚠️ Crashed: this chat's history is too big to shrink.";
export function crashReasonFor(content) {
  const t = String(content ?? "");
  return /Context is too large|Auto-compaction could not recover this turn/i.test(t) ? CRASH_REASON_TEXT : null;
}
export function looksLikeProviderErrorLeak(content) {
  const t = String(content ?? "").trim();
  if (!t) return false;
  try { return PROVIDER_ERROR_PATTERNS.some((re) => re.test(t)); } catch { return false; }
}

// #104A (DRO 2026-10-28, msg 33 in -1003975667535 topic 1): the turn already posted
// via message(action=send) into topic 23, so the model's empty final answer was
// correct silence. The tool-less finalization fallback then forced a visible recap,
// "Posted inside “Swipe Reply Always.”", which passed as reply_quote. AGENTS.md: no
// narration of my own actions; done & nothing new -> react, don't post. Narrow on
// purpose: short text that opens with a self-action verb, only right after a tool
// send to the same chat.
const POST_SEND_NARRATION_RE = /^\s*(?:✅\s*)?(?:done[.,!:]?\s*)?(?:(?:i\s+(?:have\s+|just\s+|already\s+)?|i'?ve\s+(?:just\s+|already\s+)?|just\s+|already\s+))?(?:posted|reposted|sent|resent|replied|moved|created|added|shared|forwarded|published|delivered|dropped|pinned|put\s+it|made\s+the\s+(?:post|topic))\b/i;
const BARE_DONE_RE = /^\s*(?:✅\s*)?(?:done|listo|posted|sent|ok)\s*[.!]?\s*$/i;
export function looksLikePostSendNarration(content) {
  const t = String(content ?? "").trim();
  if (!t || t.length > 160 || t.split("\n").length > 2) return false;
  return BARE_DONE_RE.test(t) || POST_SEND_NARRATION_RE.test(t);
}
// #309A (DRO 2026-10-29, -1004383395852 topic 3268 msg 6182): Fio replied "@dro238" to an
// Alfred message. The reply counted as an implicit mention, the model rightly returned an empty
// answer twice, and core then posted "⚠️ Agent couldn't generate a response. Please try again."
// Silence is a valid answer when the latest inbound in that chat did not explicitly address
// Alfred (no name, command, expense topic or DM trigger), so that generic notice is dropped.
// The side-effects variant ("some tool actions may have already been executed") always shows.
// 2b/2c (DRO 2026-10-30): core's failure notices read like system errors ("⚠️ Agent couldn't generate a response",
// "Agent run failed (model: …)", "OpenClaw couldn't produce or deliver a reply … Reference: …"). They become the
// owner-approved plain lines; any bridge <footer> is kept. Unaddressed chats still drop them (#309A, below).
const EMPTY_NOTICE_CORE_RE = /^\s*⚠️?\s*Agent couldn['’]t generate a response\.\s*Please try again\.?\s*/u;
const FAILED_NOTICE_CORE_RE = /^\s*⚠️?\s*(?:Agent couldn['’]t generate a response\.\s*Note: some tool actions may have already been executed[^<]*|Agent run failed \(model: [^)]*\)\.?[^<]*|OpenClaw couldn['’]t produce or deliver a reply\.[^<]*)/u;
const NO_SUMMARY_NOTICE_RE = /^\s*([^\n]{1,80}\n+)?\s*The tool run finished, but no final summary was produced\.\s*I did not repeat any completed actions\.?\s*$/u;
const UPDATE_CAUSE_RE = /during gateway restart|was reloaded or disabled|gateway (?:is )?restarting/i;
export const NOTHING_TO_ADD_TEXT = "Let me know if I can assist here with anything else.";
export const MODEL_FAILED_TEXT = "Your message was received, but my brain (the AI model) failed while answering. Please send it again.";
export const UPDATE_FAILED_TEXT = "Your message was received, but I lost my connection while one of our devs pushed an update to my brain. Please send it again.";
function footerOf(t) { const m = /<footer>[\s\S]*<\/footer>\s*$/u.exec(t); return m ? "\n" + m[0].trim() : ""; }
export function failureNoticeRewrite(content) {
  const t = String(content ?? "");
  const rest = t.replace(/<footer>[\s\S]*<\/footer>\s*$/u, "");
  const failed = FAILED_NOTICE_CORE_RE.exec(rest);
  if (failed && failed[0].trim().length === rest.trim().length) {
    const toolNote = /some tool actions may have already been executed/i.test(rest) ? " Some of the steps may already have run, so check before resending." : "";
    return (UPDATE_CAUSE_RE.test(rest) ? UPDATE_FAILED_TEXT : MODEL_FAILED_TEXT + toolNote) + footerOf(t);
  }
  const empty = EMPTY_NOTICE_CORE_RE.exec(rest);
  if (empty && empty[0].length === rest.length) return NOTHING_TO_ADD_TEXT + footerOf(t);
  // 2026-11-16 (Deiby chat, "Confío en Alfred"): core's newer empty-answer notice, posted when every model chose
  // silence after a tool step. Same owner rule as the notice above; a one-line card title in front is kept.
  const noSummary = NO_SUMMARY_NOTICE_RE.exec(rest);
  if (noSummary) return (noSummary[1] ?? "") + NOTHING_TO_ADD_TEXT + footerOf(t);
  return null;
}
export function isFailureOrEmptyNotice(content) { return isEmptyAnswerNotice(content) || failureNoticeRewrite(content) !== null; }
const EMPTY_ANSWER_NOTICE_RE = /^\s*⚠️?\s*Agent couldn['’]t generate a response\.\s*Please try again\.?\s*(?:<footer>[\s\S]*<\/footer>\s*)?$/u;
export function isEmptyAnswerNotice(content) {
  return EMPTY_ANSWER_NOTICE_RE.test(String(content ?? ""));
}
const EXPLICIT_INBOUND_TTL_MS = 10 * 60 * 1000;
const explicitInbound = new Map(); // threadKey and conv key -> latest inbound { t, explicit }
export function recordInboundExplicitness({ channel, conv, threadId, explicit }, now = Date.now()) {
  const rec = { t: now, explicit: explicit === true };
  explicitInbound.set(threadKey(channel, conv, threadId), rec);
  explicitInbound.set(threadKey(channel, conv, null), rec);
  if (explicitInbound.size > 2000) explicitInbound.delete(explicitInbound.keys().next().value);
}
/** true only when the chat's latest inbound is known, fresh, and was NOT an explicit address. */
export function latestInboundUnaddressed({ channel, conv, threadId }, now = Date.now()) {
  const rec = explicitInbound.get(threadKey(channel, conv, threadId)) ??
    ((threadId == null || threadId === "") ? explicitInbound.get(threadKey(channel, conv, null)) : undefined);
  return !!rec && now - rec.t <= EXPLICIT_INBOUND_TTL_MS && rec.explicit === false;
}

const toolSendsByConv = new Map(); // exact confirmed originating run, never a chat-wide allow/deny window
function confirmedSendKey({ channel, conv, threadId, sessionKey, runId }) {
  if (typeof sessionKey !== 'string' || !sessionKey.startsWith('agent:') || typeof runId !== 'string' || !runId) return null;
  const source = parseSessionKey(sessionKey);
  if (!source || source.channel !== channel || source.conv !== normalizeConv(conv) || String(source.threadId ?? '') !== String(threadId ?? '')) return null;
  return JSON.stringify([channel, normalizeConv(conv), String(threadId ?? ''), sessionKey, runId]);
}
export function noteToolSend(scope, now = Date.now()) {
  const key = confirmedSendKey(scope);
  if (!key || scope.confirmed !== true || !/^[1-9]\d*$/.test(String(scope.messageId ?? ''))) return false;
  toolSendsByConv.set(key, { ts: now, threadId: scope.threadId ?? null });
  for (const [id, record] of toolSendsByConv) if (now - record.ts > 90_000) toolSendsByConv.delete(id);
  return true;
}
export function recentToolSend(scope, now = Date.now(), windowMs = 90_000) {
  const key = confirmedSendKey(scope), rec = key && toolSendsByConv.get(key);
  if (!rec || now < rec.ts || now - rec.ts > windowMs) return null;
  return { ageMs: now - rec.ts, threadId: rec.threadId };
}

// Patch B (2026-07-24): mirrored helper/button strings are not real human
// continuation. They must not keep an owner/open window alive.
export function looksLikeMirroredHelperInbound(content) {
  const t = String(content ?? "").trim();
  if (!t) return false;
  return /^(?:br\/|tdp\/|set_avatar_|tdp\b|br\b)/i.test(t);
}

// ---- shared in-process state (singleton via module cache) ----
const lastAddressed = new Map();     // key -> ts Alfred was addressed in thread
const unsolicitedSends = new Map();  // key -> [ts] allowed unsolicited (rate cap)
const automationRuns = new Map();    // sessionKey -> ts (trigger-6: cron/heartbeat turn)
const topicNames = new Map();        // channel:conv:threadId -> topic title (from inbound)
const ADDRESSED_TTL_MS = 60 * 60 * 1000;
const AUTOMATION_TTL_MS = 60 * 60 * 1000;
const TOPICNAME_TTL_MS = 24 * 60 * 60 * 1000;

// The MCP send path carries a numeric threadId but NOT the topic title, so the
// allowlistTopicNames/expense_topic rules could never fire outbound. We learn
// threadId->title from every inbound (message_received exposes both) and resolve
// it at send time. File-backed so a cron send in a separate worker still sees it.
const TOPICMAP_FILE = join(DATA_DIR, "topicmap.json");
function loadTopicFile() {
  try { if (existsSync(TOPICMAP_FILE)) return JSON.parse(readFileSync(TOPICMAP_FILE, "utf-8")); }
  catch { /* ignore */ }
  return {};
}
export function recordTopicName({ channel, conv, threadId }, name, now = Date.now()) {
  if (!name || threadId == null || threadId === "") return;
  const key = threadKey(channel, conv, threadId);
  topicNames.set(key, { name: String(name), t: now });
  try {
    const disk = loadTopicFile();
    disk[key] = { name: String(name), t: now };
    writeFileSync(TOPICMAP_FILE, JSON.stringify(disk), "utf-8");
  } catch { /* best effort */ }
}
export function lookupTopicName(channel, conv, threadId, now = Date.now()) {
  const key = threadKey(channel, conv, threadId);
  let e = topicNames.get(key);
  if (!e) {
    const disk = loadTopicFile();
    if (disk[key]) { e = disk[key]; topicNames.set(key, e); }
  }
  if (!e) return null;
  if (now - e.t > TOPICNAME_TTL_MS) return null;
  return e.name;
}

// Records that a thread was addressed. `trigger` (name/command/expense_topic/dm)
// is stored so decide() can tell a real "Alfred..."/name address (opens a chat
// window) from a bare command (runs in the prod bot, must NOT open a window).
// File-backed (Sami msg 2175): the solicited-window store was in-memory only, so every
// gateway restart wiped it and the whole group went silent until someone re-@mentioned
// Alfred. Write-through to disk here + hydrate on boot (below) so live windows survive a
// restart. Same topicmap.json pattern.
const ADDRESSED_FILE = join(DATA_DIR, process.env.NODE_TEST_CONTEXT ? "addressed.test.json" : "addressed.json");
function loadAddressedFile() {
  try { if (existsSync(ADDRESSED_FILE)) return JSON.parse(readFileSync(ADDRESSED_FILE, "utf-8")); }
  catch { /* ignore */ }
  return {};
}
export function recordInbound({ channel, conv, threadId, trigger, senderId }, now = Date.now()) {
  const key = threadKey(channel, conv, threadId);
  const rec = { t: now, trigger: trigger ?? null, senderId: senderId != null ? String(senderId) : null };
  lastAddressed.set(key, rec);
  try {
    const disk = loadAddressedFile();
    disk[key] = rec;
    writeFileSync(ADDRESSED_FILE, JSON.stringify(disk), "utf-8");
  } catch { /* best effort */ }
}

// Rule g (free half): the LATEST inbound's addressing state per thread, regardless
// of whether it addressed Alfred. addressed is wasMentioned (from inbound_claim, the
// authoritative gateway mention signal) or a name/command trigger (from
// message_received). senderId lets the window stay open for the SAME addresser
// continuing the exchange. In-process only (shadow phase): a cross-worker miss just
// drops a shadow log, it cannot change a live allow/block while windowScopeShadowMode.
const lastInboundState = new Map(); // threadKey -> { t, addressed, senderId }
const LAST_INBOUND_TTL_MS = 60 * 60 * 1000;
// File-backed alongside lastAddressed (Sami msg 2175): rule-g window-scope reads this
// latest-inbound state, so it too must survive a restart or the addresser-scope check
// loses its footing after boot.
const INBOUND_STATE_FILE = join(DATA_DIR, process.env.NODE_TEST_CONTEXT ? "inbound-state.test.json" : "inbound-state.json");
function loadInboundStateFile() {
  try { if (existsSync(INBOUND_STATE_FILE)) return JSON.parse(readFileSync(INBOUND_STATE_FILE, "utf-8")); }
  catch { /* ignore */ }
  return {};
}
export function recordInboundState({ channel, conv, threadId, addressed, senderId, synced, self, synthetic }, now = Date.now()) {
  const key = threadKey(channel, conv, threadId);
  const sid = senderId != null ? String(senderId) : null;
  // Sticky synced/self stamp (Sami msg 2273): message_received stamps ⭑/self from the
  // content, but inbound_claim fires immediately after for the SAME message with no
  // content and would overwrite the stamp to false. Preserve a true stamp from a prior
  // write of the same message (same sender, <5s) so the mention-upgrade can't wipe it.
  const prev = lastInboundState.get(key);
  const sameMsg = prev && prev.senderId === sid && (now - prev.t) < 5000;
  const rec = {
    t: now,
    addressed: !!addressed,
    senderId: sid,
    synced: !!synced || (!!sameMsg && !!prev.synced),
    self: !!self || (!!sameMsg && !!prev.self),
    synthetic: !!synthetic || (!!sameMsg && !!prev.synthetic),
  };
  lastInboundState.set(key, rec);
  if (lastInboundState.size > 5000) {
    for (const [k, v] of lastInboundState) if (now - v.t > LAST_INBOUND_TTL_MS) lastInboundState.delete(k);
  }
  try {
    const disk = loadInboundStateFile();
    disk[key] = rec;
    writeFileSync(INBOUND_STATE_FILE, JSON.stringify(disk), "utf-8");
  } catch { /* best effort */ }
}
export function latestInbound(key, now = Date.now()) {
  const e = lastInboundState.get(key);
  if (!e) return null;
  if (now - e.t > LAST_INBOUND_TTL_MS) { lastInboundState.delete(key); return null; }
  return e;
}

// Owner-addressed window (Sami msg 2364). ROOT CAUSE it fixes: the solicited window is
// keyed by threadKey(channel,conv,threadId). A General-topic inbound arrives thr=null so
// its key ends ":", but Alfred's send targets thr=1 so its key ends ":1" — DIFFERENT
// keys. So an owner @mention or direct reply opened a window the send could never find,
// and the send fell through to unsolicited_not_addressed. Owners saw "Alfred crashed" /
// total silence while Alfred was running fine. This store is deliberately conv-level and
// threadId-AGNOSTIC (keyed channel:conv), so an owner address anywhere in the conv covers
// a send anywhere in the same conv. It is OWNER-ONLY (cfg.ownerSenderIds) so it cannot
// widen non-owner traffic, and it sits LAST in decide() so every other gate (guest-sync,
// star-parent, hold-narration, rate cap) still runs first. File-backed for restart
// survival, same pattern as addressed.json.
const ownerAddressed = new Map(); // `${channel}:${conv}` -> { t, senderId, via }
const OWNER_ADDRESSED_FILE = join(DATA_DIR, process.env.NODE_TEST_CONTEXT ? "owner-addressed.test.json" : "owner-addressed.json");
export function ownerConvKey(channel, conv) { return `${String(channel ?? "")}:${normalizeConv(conv)}`; }
function loadOwnerAddressedFile() {
  try { if (existsSync(OWNER_ADDRESSED_FILE)) return JSON.parse(readFileSync(OWNER_ADDRESSED_FILE, "utf-8")); }
  catch { /* ignore */ }
  return {};
}
function normalizeE164Like(value) {
  const s = String(value ?? "").trim();
  if (!s) return "";
  return s.replace(/\D/g, "");
}
export function isOwnerSender(cfg, senderId) {
  if (senderId == null) return false;
  const ids = Array.isArray(cfg?.ownerSenderIds) ? cfg.ownerSenderIds : [];
  return ids.map(String).includes(String(senderId));
}
export function isOwnerBridgeSender(cfg, senderE164) {
  const n = normalizeE164Like(senderE164);
  if (!n) return false;
  const vals = Array.isArray(cfg?.ownerBridgeSenderE164s) ? cfg.ownerBridgeSenderE164s : [];
  return vals.map(normalizeE164Like).includes(n);
}
export function recordOwnerAddressed({ channel, conv, senderId, via }, now = Date.now()) {
  const key = ownerConvKey(channel, conv);
  const rec = { t: now, senderId: senderId != null ? String(senderId) : null, via: via || null };
  ownerAddressed.set(key, rec);
  try {
    const disk = loadOwnerAddressedFile();
    disk[key] = rec;
    writeFileSync(OWNER_ADDRESSED_FILE, JSON.stringify(disk), "utf-8");
  } catch { /* best effort */ }
}
export function ownerAddressedFresh(channel, conv, now = Date.now(), windowMs) {
  const key = ownerConvKey(channel, conv);
  const e = ownerAddressed.get(key);
  if (!e || e.t == null) return null;
  if (now - e.t > windowMs) { ownerAddressed.delete(key); return null; }
  return e;
}

// Boot hydration (Sami msg 2175): runs once per process on module init (singleton via
// module cache) so a gateway restart reloads the live windows instead of wiping them.
// TTL-filtered on load so a restart never resurrects a window that already expired.
(function hydrateWindowStores(now = Date.now()) {
  try {
    for (const [k, v] of Object.entries(loadAddressedFile())) {
      if (v && typeof v === "object" && v.t != null && now - v.t <= ADDRESSED_TTL_MS) lastAddressed.set(k, v);
    }
  } catch { /* ignore */ }
  try {
    for (const [k, v] of Object.entries(loadInboundStateFile())) {
      if (v && typeof v === "object" && v.t != null && now - v.t <= LAST_INBOUND_TTL_MS) lastInboundState.set(k, v);
    }
  } catch { /* ignore */ }
  try {
    for (const [k, v] of Object.entries(loadOwnerAddressedFile())) {
      if (v && typeof v === "object" && v.t != null && now - v.t <= ADDRESSED_TTL_MS) ownerAddressed.set(k, v);
    }
  } catch { /* ignore */ }
  if (!process.env.NODE_TEST_CONTEXT) {
    logLine({ event: "boot_hydrate", addressedKeys: lastAddressed.size, inboundStateKeys: lastInboundState.size });
  }
})();

// Pure: is the open solicited window still Alfred's to speak into? True when the
// latest inbound itself addressed Alfred, OR came from the person who opened the
// window (same-addresser continuation). Null latest = unknown => treat as ok (do
// not over-suppress on missing state). Exported for unit tests.
export function windowScopeOk(latest, windowAddresser) {
  if (!latest) return true;
  if (latest.synthetic) return false;
  if (latest.addressed) return true;
  if (windowAddresser != null && latest.senderId != null && String(latest.senderId) === String(windowAddresser)) return true;
  return false;
}

// Cause-3 window-refresh leniency (Sami msg 2171). Only consulted when windowScopeOk
// already returned false — i.e. inside an OPEN window whose latest inbound came from a
// different, non-addressing participant. True when that latest inbound is a real,
// identifiable participant posting into the live exchange (any active participant keeps
// the window solicited) or it addressed Alfred. Null latest = no participant to keep it
// alive => false (do not manufacture solicitation). Exported for unit tests.
export function windowRefreshOk(latest) {
  if (!latest) return false;
  if (latest.synthetic) return false;
  if (latest.addressed) return true;
  return latest.senderId != null;
}

// Synced/self guard (Sami msg 2273): a latest inbound that is Alfred's OWN bridged
// traffic — a ⭑ WA-sync line that round-tripped back as an inbound (synced) or one
// authored by a self account (self) — is NOT a real participant, so it must not refresh
// an open window. Pure predicate; the shadow gate lives at the decide() call site.
export function syncedInbound(latest) {
  return !!(latest && (latest.synced || latest.self));
}

// Rule-8 parent map: remembers, per inbound message id, whether it carried the ⭑
// WA-sync marker and whether it was addressed to Alfred. The send gate looks up
// the reply-quote's parent (p.replyTo) to decide if Alfred is jumping into a
// human<->guest bridge exchange. Keyed by channel:conv:messageId (Telegram ids
// are unique per chat, not globally). In-process only for now — interactive
// Darren replies are handled in the same gateway process as the inbound; if
// shadow logs show cross-process misses we file-back it like autoruns.json.
const inboundMsgs = new Map(); // `${channel}:${conv}:${messageId}` -> { hasStar, addressed, isCommand, synthetic, self, ownerBridge, t }
const INBOUND_MSG_TTL_MS = 24 * 60 * 60 * 1000;
// File-backed (autoruns.json pattern): a reply-quote's parent inbound may have been
// recorded by a different worker than the one running the send gate. Persist so
// lookupParent resolves cross-process instead of over-allowing on a blind miss.
const PARENT_FILE = join(DATA_DIR, "parent-map.json");
function loadParentFile() {
  try { if (existsSync(PARENT_FILE)) return JSON.parse(readFileSync(PARENT_FILE, "utf-8")); }
  catch { /* ignore */ }
  return {};
}
export function recordInboundMessage({ channel, conv, messageId }, { hasStar, addressed, isCommand, synthetic, self, ownerBridge, ownerRequest } = {}, now = Date.now()) {
  if (messageId == null || messageId === "") return;
  const k = `${channel}:${conv}:${messageId}`;
  // Merge-OR flags with any prior record of the SAME message (Sami msg 2273): the relay
  // path (recordSelfMessage, self-only) and message_received (hasStar/addressed) can both
  // write this key for one bridged line in either order; a later write must not clear an
  // earlier true flag, or the ⭑ guest stamp / self stamp would race away. Only merge a
  // still-fresh prior record (same message id => same underlying facts).
  let prev = inboundMsgs.get(k);
  if (!prev) { const disk = loadParentFile(); if (disk[k]) prev = disk[k]; }
  if (prev && (now - (prev.t ?? 0) > INBOUND_MSG_TTL_MS)) prev = null;
  const rec = {
    hasStar: !!hasStar || !!(prev && prev.hasStar),
    addressed: !!addressed || !!(prev && prev.addressed),
    isCommand: !!isCommand || !!(prev && prev.isCommand),
    synthetic: !!synthetic || !!(prev && prev.synthetic),
    self: !!self || !!(prev && prev.self),
    ownerBridge: !!ownerBridge || !!(prev && prev.ownerBridge),
    ownerRequest: ownerRequest ?? prev?.ownerRequest ?? null,
    t: now,
  };
  inboundMsgs.set(k, rec);
  if (inboundMsgs.size > 5000) {
    for (const [mk, v] of inboundMsgs) if (now - v.t > INBOUND_MSG_TTL_MS) inboundMsgs.delete(mk);
  }
  try {
    const disk = loadParentFile();
    for (const dk of Object.keys(disk)) if (now - (disk[dk]?.t ?? 0) > INBOUND_MSG_TTL_MS) delete disk[dk];
    disk[k] = rec;
    writeFileSync(PARENT_FILE, JSON.stringify(disk), "utf-8");
  } catch { /* best effort */ }
}
// Record one of Alfred's OWN sent messages so a later quote-reply TO it resolves as
// self-quote (a reply to my own message is genuinely solicited). Fired from the
// message_sent hook, which is the only place the gateway hands back the sent id.
export function recordSelfMessage({ channel, conv, messageId }, now = Date.now()) {
  recordInboundMessage({ channel, conv, messageId }, { self: true }, now);
}
// A quote-reply auto-allows only when its parent is genuinely Alfred-facing: the
// parent was addressed to Alfred, or it is one of Alfred's own sent messages. An
// unknown parent (null) or a human<->human parent does not qualify.
export function replyQuoteQualifies(parent) {
  return !!parent && (parent.addressed === true || parent.self === true);
}
// Reply-to-Alfred detector (Sami msg 2194): is THIS inbound a reply whose target is one
// of Alfred's own messages? Two independent signals so an MCP-tool send (never captured
// by message_sent) is still caught: (a) the reply's parent id resolves to a recorded
// self-send (parent.self); (b) the reply target's author id is one of Alfred's account
// ids (cfg.selfSenderIds). Returns { isSelf, via } for the inbound hook to open a fresh
// addressed window regardless of any prior TTL expiry. Read-only, no side effects.
export function replyTargetsSelf({ channel, conv, replyToId, replyToSenderId }, cfg = readConfig(), now = Date.now()) {
  if (replyToId != null && replyToId !== "") {
    const parent = lookupParent(channel, conv, replyToId, now);
    if (parent && parent.self === true) return { isSelf: true, via: "self_parent" };
  }
  if (replyToSenderId != null && replyToSenderId !== "" && Array.isArray(cfg.selfSenderIds)
      && cfg.selfSenderIds.map(String).includes(String(replyToSenderId))) {
    return { isSelf: true, via: "self_sender" };
  }
  // Gateway populates md.replyToSender with the display name (e.g. "Alfred"), not the
  // numeric id, so selfSenderIds never matched on the real reply path. Match the same
  // field case-insensitively against selfSenderNames so a reply-to-Alfred re-opens the
  // window even when replyToSenderId is a name string.
  if (replyToSenderId != null && replyToSenderId !== "" && Array.isArray(cfg.selfSenderNames)) {
    const s = String(replyToSenderId).toLowerCase();
    for (const n of cfg.selfSenderNames) {
      if (n != null && String(n).toLowerCase() === s) {
        return { isSelf: true, via: "self_sender_name" };
      }
    }
  }
  return { isSelf: false, via: null };
}
export function lookupParent(channel, conv, messageId, now = Date.now()) {
  if (messageId == null || messageId === "") return null;
  const k = `${channel}:${conv}:${messageId}`;
  let e = inboundMsgs.get(k);
  if (!e) { const disk = loadParentFile(); if (disk[k]) { e = disk[k]; inboundMsgs.set(k, e); } }
  if (!e) return null;
  if (now - e.t > INBOUND_MSG_TTL_MS) return null;
  return e;
}

// Rule (e) synced-thread map: a thread is "guest-synced" once we've seen an inbound
// carrying the ⭑ WA-sync marker in it. A NON-reply send into such a thread means
// Alfred is INITIATING into a human<->guest bridge exchange. Thread-level (not
// message-level) because the intrusion is about the thread's nature, not one parent.
const syncedThreads = new Map(); // threadKey -> ts of last ⭑ inbound
const SYNCED_TTL_MS = 24 * 60 * 60 * 1000;
// File-backed (autoruns.json pattern): the ⭑ inbound that marks a thread guest-synced
// and a later initiating send can land in different workers. Persist so isSyncedThread
// (rule e) still fires cross-process instead of over-allowing on a blind miss.
const SYNCED_FILE = join(DATA_DIR, "synced-threads.json");
function loadSyncedFile() {
  try { if (existsSync(SYNCED_FILE)) return JSON.parse(readFileSync(SYNCED_FILE, "utf-8")); }
  catch { /* ignore */ }
  return {};
}
export function recordSyncedThread({ channel, conv, threadId }, now = Date.now()) {
  const key = threadKey(channel, conv, threadId);
  syncedThreads.set(key, now);
  if (syncedThreads.size > 5000) {
    for (const [k, t] of syncedThreads) if (now - t > SYNCED_TTL_MS) syncedThreads.delete(k);
  }
  try {
    const disk = loadSyncedFile();
    for (const dk of Object.keys(disk)) if (now - disk[dk] > SYNCED_TTL_MS) delete disk[dk];
    disk[key] = now;
    writeFileSync(SYNCED_FILE, JSON.stringify(disk), "utf-8");
  } catch { /* best effort */ }
}
export function isSyncedThread({ channel, conv, threadId }, now = Date.now()) {
  const key = threadKey(channel, conv, threadId);
  let t = syncedThreads.get(key);
  if (t == null) { const disk = loadSyncedFile(); if (disk[key] != null) { t = disk[key]; syncedThreads.set(key, t); } }
  if (t == null) return false;
  if (now - t > SYNCED_TTL_MS) { syncedThreads.delete(key); return false; }
  return true;
}

// Alfred-originated threads (Fio 2026-10-12): threadKey -> { t, by }. Stamped when an
// owner-opened run has Alfred INITIATE (non-reply) into a thread; read by decide() to let
// guest-bridge replies in that thread through. File-backed like synced-threads.json.
const ORIGINATED_FILE = join(DATA_DIR, process.env.NODE_TEST_CONTEXT ? "originated-threads.test.json" : "originated-threads.json");
function loadOriginatedFile() {
  try { if (existsSync(ORIGINATED_FILE)) return JSON.parse(readFileSync(ORIGINATED_FILE, "utf-8")); }
  catch { /* ignore */ }
  return {};
}
export function recordOriginatedThread({ channel, conv, threadId, by }, now = Date.now(), cfg = readConfig()) {
  if (threadId == null || threadId === "") return false;
  const key = threadKey(channel, conv, threadId);
  const ttl = cfg.originatedTtlDays * 24 * 60 * 60 * 1000;
  try {
    const disk = loadOriginatedFile();
    for (const dk of Object.keys(disk)) if (now - (disk[dk]?.t ?? 0) > ttl) delete disk[dk];
    disk[key] = { t: now, by: by == null ? null : String(by) };
    writeFileSync(ORIGINATED_FILE, JSON.stringify(disk), "utf-8");
    return true;
  } catch { return false; }
}
// FSC trigger window: ownerConvKey -> { t, senderId }. File-backed (inbound and send can
// land in different workers). 30 min covers a multi-topic outreach run.
const FSC_TRIGGER_FILE = join(DATA_DIR, process.env.NODE_TEST_CONTEXT ? "fsc-trigger.test.json" : "fsc-trigger.json");
const FSC_TRIGGER_TTL_MS = 30 * 60 * 1000;
function loadFscTriggerFile() {
  try { if (existsSync(FSC_TRIGGER_FILE)) return JSON.parse(readFileSync(FSC_TRIGGER_FILE, "utf-8")); }
  catch { /* ignore */ }
  return {};
}
export function recordFscTrigger({ channel, conv, senderId }, now = Date.now()) {
  try {
    const disk = loadFscTriggerFile();
    for (const k of Object.keys(disk)) if (now - (disk[k]?.t ?? 0) > FSC_TRIGGER_TTL_MS) delete disk[k];
    disk[ownerConvKey(channel, conv)] = { t: now, senderId: String(senderId) };
    writeFileSync(FSC_TRIGGER_FILE, JSON.stringify(disk), "utf-8");
  } catch { /* best effort */ }
}
export function fscTriggerFresh(channel, conv, now = Date.now()) {
  const rec = loadFscTriggerFile()[ownerConvKey(channel, conv)];
  if (!rec || typeof rec.t !== "number" || now - rec.t > FSC_TRIGGER_TTL_MS) return null;
  return rec;
}
export function isOriginatedThread({ channel, conv, threadId }, now = Date.now(), cfg = readConfig()) {
  if (threadId == null || threadId === "") return false;
  const rec = loadOriginatedFile()[threadKey(channel, conv, threadId)];
  if (!rec || typeof rec.t !== "number") return false;
  return now - rec.t <= cfg.originatedTtlDays * 24 * 60 * 60 * 1000;
}

// Rule (c) per-turn send counter. agent_turn_prepare resets the count for a
// sessionKey; each message(action=send) on before_tool_call increments it. A count
// > 1 means the agent is firing a 2nd+ message in the same turn (rapid-fire).
const turnSends = new Map(); // sessionKey -> { count, t }
const TURN_SEND_TTL_MS = 10 * 60 * 1000;
export function resetTurnSends(sessionKey, now = Date.now()) {
  if (!sessionKey) return;
  turnSends.set(String(sessionKey), { count: 0, t: now, parents: new Set() });
  if (turnSends.size > 5000) {
    for (const [k, v] of turnSends) if (now - v.t > TURN_SEND_TTL_MS) turnSends.delete(k);
  }
}
export function noteTurnSend(sessionKey, now = Date.now()) {
  const id = String(sessionKey ?? "");
  if (!id) return 1; // no key => cannot track, treat as first (never block)
  let e = turnSends.get(id);
  if (!e || now - e.t > TURN_SEND_TTL_MS) e = { count: 0, t: now, parents: new Set() };
  e.count += 1;
  e.t = now;
  turnSends.set(id, e);
  return e.count;
}

// Rapid-fire decision with the distinct-reply exemption (Sami msg 2215, 2026-07-16).
// Increments the per-turn send count for sessionKey and classifies the send:
//   - count <= 1        => first send, never blocks
//   - reply to a parent id not yet replied to this turn AND count <= cap => EXEMPT
//   - non-reply, duplicate-parent, or over-cap => rapid-fire (block-eligible)
// The struct carries a `parents` Set of already-replied parent ids for this turn.
// Backfills parents on legacy entries (noteTurnSend path) so the two can coexist.
// Codex can invoke the policy during native approval and dynamic execution.
// Count a logical call once, and isolate runs even without agent_turn_prepare.
function stableCallValue(value) {
  if (Array.isArray(value)) return value.map(stableCallValue);
  if (value && typeof value === "object") return Object.fromEntries(
    Object.keys(value).sort().map(key => [key, stableCallValue(value[key])]),
  );
  return value;
}
export function rapidFireCheck({ sessionKey, replyTo, runId, toolCallId, params } = {}, cfg = readConfig(), now = Date.now()) {
  const id = sessionKey ? (runId ? JSON.stringify([String(sessionKey), String(runId)]) : String(sessionKey)) : "";
  if (!id) return { count: 1, block: false, exempt: false, reason: "no_session_key" };
  let e = turnSends.get(id);
  if (!e || now - e.t > TURN_SEND_TTL_MS) e = { count: 0, t: now, parents: new Set() };
  if (!e.parents) e.parents = new Set();
  if (!e.calls) e.calls = new Map();
  const callKey = toolCallId ? JSON.stringify([String(toolCallId), createHash("sha256")
    .update(JSON.stringify(stableCallValue(params ?? { replyTo: replyTo ?? null }))).digest("hex")]) : null;
  if (callKey && e.calls.has(callKey)) return e.calls.get(callKey);
  const pid = (replyTo == null || replyTo === "") ? null : String(replyTo);
  const isReply = pid != null;
  const distinctParent = isReply && !e.parents.has(pid);
  e.count += 1;
  e.t = now;
  if (isReply) e.parents.add(pid);
  turnSends.set(id, e);
  const count = e.count;
  const cap = (typeof cfg.rapidFireExemptCap === "number" && cfg.rapidFireExemptCap >= 1) ? cfg.rapidFireExemptCap : 5;
  const result = count <= 1
    ? { count, block: false, exempt: false, reason: "first_send" }
    : isReply && distinctParent && count <= cap
      ? { count, block: false, exempt: true, reason: "distinct_reply_exempt" }
      : { count, block: true, exempt: false, reason: !isReply ? "non_reply" : !distinctParent ? "duplicate_parent" : "over_cap" };
  if (callKey) e.calls.set(callKey, result);
  if (turnSends.size > 5000) {
    for (const [key, entry] of turnSends) if (now - entry.t > TURN_SEND_TTL_MS) turnSends.delete(key);
  }
  return result;
}

// Marks a sessionKey as automation-originated. Called from agent_turn_prepare
// when ctx.trigger is cron/heartbeat. The send gate matches the SAME sessionKey
// back on before_tool_call to allow the send as legit automation.
// Why sessionKey and not runId: a ctx-dump on the real send path proved runId is
// null on before_tool_call, but sessionKey IS present on BOTH hooks and is
// identical for a given turn (cron turns carry a unique
// `agent:main:cron:<jobId>:run:<runId>` sessionKey; user turns carry a stable
// per-chat sessionKey). Keying off runId could never match — that was the bug.
// File-backed: cron turn + send can run in separate workers, so persist to disk
// so whichever process runs before_tool_call can still resolve the automation turn.
const AUTORUN_FILE = join(DATA_DIR, "autoruns.json");
function loadAutoFile() {
  try { if (existsSync(AUTORUN_FILE)) return JSON.parse(readFileSync(AUTORUN_FILE, "utf-8")); }
  catch { /* ignore */ }
  return {};
}
export function recordAutomationSession(sessionKey, now = Date.now()) {
  if (!sessionKey) return;
  automationRuns.set(String(sessionKey), now);
  try {
    const disk = loadAutoFile();
    for (const k of Object.keys(disk)) if (now - disk[k] > AUTOMATION_TTL_MS) delete disk[k];
    disk[String(sessionKey)] = now;
    writeFileSync(AUTORUN_FILE, JSON.stringify(disk), "utf-8");
  } catch { /* best effort */ }
}
export function isAutomationSession(sessionKey, now = Date.now()) {
  const id = String(sessionKey ?? "");
  if (!id) return false;
  let t = automationRuns.get(id);
  if (t == null) { const disk = loadAutoFile(); if (disk[id] != null) { t = disk[id]; automationRuns.set(id, t); } }
  if (t == null) return false;
  if (now - t > AUTOMATION_TTL_MS) { automationRuns.delete(id); return false; }
  return true;
}

// ---- Announce-gate v2 breadcrumb (Sami msg 2036, 2026-07-13, extension-only) ----
// The message_sending hook (index.js HOOK 4) has NO sessionKey, so it cannot call
// isAutomationSession() to recognize a legit cron/heartbeat delivery. agent_turn_prepare
// DOES see ctx.trigger, so on an automation turn it stamps this coarse, time-based
// breadcrumb; message_sending then treats any delivery within announceBreadcrumbTtlMs
// as automation. Deliberately global (not conv/thread-scoped): the send hook lacks a
// reliable turn->conv link, and Sami accepted the resulting "staleness edge" (a non-cron
// send inside the TTL is mislabeled) as a WATCHED risk, not a blocker. File-backed on the
// autoruns.json pattern so a cron turn + its delivery in separate workers still resolve.
let automationBreadcrumbTs = null;
const AUTO_BREADCRUMB_FILE = join(DATA_DIR, "auto-breadcrumb.json");
export function recordAutomationBreadcrumb(now = Date.now()) {
  automationBreadcrumbTs = now;
  try { writeFileSync(AUTO_BREADCRUMB_FILE, JSON.stringify({ t: now }), "utf-8"); }
  catch { /* best effort */ }
}
// ms since the last automation turn began, or null if none on record. The caller
// compares this against announceBreadcrumbTtlMs. Reads disk when the in-process value
// is unset (cross-worker), mirroring isAutomationSession's fallback.
export function automationBreadcrumbAge(now = Date.now()) {
  let t = automationBreadcrumbTs;
  if (t == null) {
    try { if (existsSync(AUTO_BREADCRUMB_FILE)) t = JSON.parse(readFileSync(AUTO_BREADCRUMB_FILE, "utf-8"))?.t ?? null; }
    catch { /* ignore */ }
  }
  if (t == null) return null;
  return now - t;
}

function pruneAddressed(now) {
  for (const [k, v] of lastAddressed) {
    const t = typeof v === "object" && v ? v.t : v;
    if (now - t > ADDRESSED_TTL_MS) lastAddressed.delete(k);
  }
}

// Turn-scoped addressing (Silence #77, 2026-09-10). Root cause fixed: message_sending
// (HOOK 4) calls decide() with parseTarget(event.to)=threadId:null (event.to is the
// bare chat id without ":topic:N"), so its threadKey collapses to "channel:conv:" and
// the addressed record stamped under "channel:conv:1" is invisible — the send is
// blocked unsolicited_not_addressed even though the SAME send passed HOOK 2 seconds
// earlier via the reply_quote path. Turn-scoped keyed by sessionKey (with runId
// disambiguation for restart-race and abandoned-turn cases) so a threadKey shape
// mismatch cannot silently widen anything global. Also carries the sessionKey-derived
// threadKey for the fallback path (HOOK 4 lacks sessionKey — the fallback matches on
// channel+conv, threadId-agnostic, since sessionKey is thread-scoped and same-thread
// turns don't overlap; agent_end clears aggressively; 15-min sweep as a backstop for
// abandoned turns whose agent_end never fired).
const turnAddressed = new Map();
const TURN_ADDRESSED_STALE_MS = 15 * 60 * 1000;
export function lookupAddressed(channel, conv, threadId, now = Date.now()) {
  const key = threadKey(channel, conv, threadId);
  const e = lastAddressed.get(key);
  if (!e) return null;
  const t = typeof e === "object" ? e.t : e;
  if (t == null || now - t > ADDRESSED_TTL_MS) return null;
  const rec = typeof e === "object" ? e : { t };
  return { ...rec, key };
}
export function stampTurnAddressed({ sessionKey, runId, channel, conv, threadId, origin, senderId }, now = Date.now()) {
  if (!sessionKey) return;
  turnAddressed.set(sessionKey, {
    runId: runId != null ? String(runId) : null,
    threadKey: threadKey(channel, conv, threadId),
    ts: now,
    // Silence #78 (2026-09-13): origin distinguishes callback-triggered stamps
    // from name/mention/reply. turnAddressedFor requires a threadKey match for
    // callback origin so a button in chat A cannot authorize a send to chat B.
    // Legacy call sites (no origin passed) default to "addressed" — unchanged
    // lax sessionKey-only lookup, preserving Silence #77 semantics.
    origin: origin || "addressed",
    // msg-10632 fix (2026-09-22): id of the inbound sender who opened THIS run,
    // so decide()'s owner-addressed gate can check who is actually asking right
    // now instead of trusting the whole conv for windowMinutes. Resolved per-run
    // (via turnAddressedFor's sessionKey/runId or threadKey match), NOT a
    // conv-level "last sender" map, so two people talking at once in the same
    // conv on different threads/runs cannot cross-authorize each other.
    senderId: senderId != null ? String(senderId) : null,
  });
}
export function clearTurnAddressed(sessionKey, runId) {
  if (!sessionKey) return;
  const st = turnAddressed.get(sessionKey);
  if (!st) return;
  // runId mismatch = a stamp from a superseded run; leave it (the new turn's
  // stamp already overwrote in stampTurnAddressed, or its absence means the new
  // turn was unaddressed and the prepare-side clear already fired).
  if (runId != null && st.runId != null && String(runId) !== st.runId) return;
  turnAddressed.delete(sessionKey);
}
export function sweepTurnAddressed(now = Date.now()) {
  for (const [k, v] of turnAddressed) {
    if (now - v.ts > TURN_ADDRESSED_STALE_MS) turnAddressed.delete(k);
  }
}
// Match a send back to an addressed turn. Primary: sessionKey (+ runId when both
// sides have it). Fallback: threadKey — since sessionKey is thread-scoped, a
// matching threadKey identifies a still-active addressed turn on the SAME thread,
// which is what HOOK 4 (message_sending, no sessionKey) needs. The fallback also
// tries a threadId-agnostic (channel+conv only) match, because that hook can
// arrive with threadId=null while the stamp was recorded with the sessionKey-
// derived topic — the exact defect this fix exists to close.
export function turnAddressedFor({ sessionKey, runId, channel, conv, threadId }, now = Date.now()) {
  const tk = threadKey(channel, conv, threadId);
  const convPrefix = `${String(channel ?? "")}:${normalizeConv(conv)}:`;
  // Callback-origin stamps require an explicit thread match — a button in chat A
  // must not authorize a send to chat B (Silence #78 guard). Non-callback stamps
  // keep the Silence #77 semantics: sessionKey-only match, threadKey fallback
  // for HOOK 4 (message_sending) where sessionKey is absent.
  const threadMatches = (st) => {
    if (st.threadKey === tk) return true;
    if ((threadId == null || threadId === "") && st.threadKey.startsWith(convPrefix)) return true;
    return false;
  };
  if (sessionKey) {
    const st = turnAddressed.get(sessionKey);
    if (st && now - st.ts <= TURN_ADDRESSED_STALE_MS) {
      if (runId == null || st.runId == null || String(runId) === st.runId) {
        if (st.origin === "callback") {
          if (threadMatches(st)) return st;
          // Callback stamp for a different thread than this send: not usable.
          // Fall through to the scan (which also enforces threadKey).
        } else {
          return st;
        }
      }
    }
  }
  for (const st of turnAddressed.values()) {
    if (now - st.ts > TURN_ADDRESSED_STALE_MS) continue;
    if (threadMatches(st)) return st;
  }
  return null;
}
// Test-only: reset in-process state so a replay harness can drive decide()
// deterministically. Not exported to the boot flag dump; not read anywhere except
// tests. NODE_TEST_CONTEXT keeps it inert in production callers by convention.
export function _testResetTurnAddressed() { turnAddressed.clear(); }

// Callback-inbound tracker (Silence #78, 2026-09-13). Inline-button callback_data
// inbounds land in message_received with content "callback_data: …"; detectTrigger
// returns null (they carry no name/mention/reply), so lastAddressed is never
// written and agent_turn_prepare's addressed-turn stamp path is bypassed — the
// reply the bot generates in response falls to unsolicited_not_addressed. A
// button-tap IS explicit solicitation, so we record it in a SEPARATE map (keeps
// downstream rules that read lastAddressed unaffected) and agent_turn_prepare
// reads it as a fallback. 90s freshness at the stamp site (covers second-turn
// re-arms up to ~63s after a follow-up tap), 15-min live-stamp TTL after (via
// existing sweep), conv+thread scoping (see turnAddressedFor).
const lastCallback = new Map();
const CALLBACK_INBOUND_TTL_MS = 90_000;
export function recordCallbackInbound({ channel, conv, threadId, senderId }, now = Date.now()) {
  if (!channel || conv == null || conv === "" || senderId == null) return;
  const key = threadKey(channel, conv, threadId);
  lastCallback.set(key, { t: now, senderId: String(senderId), threadKey: key });
}
export function lookupCallbackInbound({ channel, conv, threadId }, now = Date.now()) {
  const key = threadKey(channel, conv, threadId);
  const e = lastCallback.get(key);
  if (!e) return null;
  if (now - e.t > CALLBACK_INBOUND_TTL_MS) { lastCallback.delete(key); return null; }
  return e;
}
export function _testResetLastCallback() { lastCallback.clear(); }

// Extract the cron job id from a cron sessionKey. Cron sessionKeys are shaped
// "agent:<agent>:cron:<jobId>:run:<runId>" (jobId is a UUID). Returns null for
// non-cron sessions (parseSessionKey handles telegram/dm/etc.). Exported for tests.
export function parseCronSessionKey(sessionKey) {
  const s = String(sessionKey ?? "");
  const m = /^agent:[^:]+:cron:([0-9a-f-]{8,})(?::run:[0-9a-f-]{4,})?/i.exec(s);
  return m ? m[1] : null;
}

// Automation-scope carve-out (2026-09-07): the isAutomationSession short-circuit used
// to allow ANY cron-turn send regardless of destination — so a hallucinated cron target
// or an @-mistake got waved through. Require the destination to be on the explicit
// allowlist. Match keys are "channel:conv" and "channel:conv:threadId"; also accepts
// bare "conv" and "conv:threadId" for defensive matches when channel is missing.
export function isCronDestinationAllowlisted({ channel, conv, threadId }, cfg) {
  const list = Array.isArray(cfg?.allowlistCronDestinations) ? cfg.allowlistCronDestinations : null;
  if (!list || !list.length) return false;
  const ch = String(channel ?? "").trim();
  const c  = String(conv ?? "").trim();
  const t  = String(threadId ?? "").trim();
  if (!c) return false;
  // Match-key symmetry (2026-09-16): a chat-level cron send arrives with threadId
  // empty/null but is the same destination as its topic-1 send — an allowlist entry
  // keyed `${ch}:${c}:1` must still match. Without the ":1" synthesis, e.g.
  // telegram:-1003716119745:1 is allowlisted yet the actual send at
  // 2026-09-16T14:00:10Z with threadId=null misses.
  const candidates = [
    ch ? `${ch}:${c}` : null,
    ch && t ? `${ch}:${c}:${t}` : null,
    ch && !t ? `${ch}:${c}:1` : null,
    c,
    t ? `${c}:${t}` : null,
    !t ? `${c}:1` : null,
  ].filter(Boolean);
  const set = new Set(list.map(String));
  return candidates.some((k) => set.has(k));
}

// Per-cron dedup: a cron job that resends the exact same body to the same destination.
// Key by (jobId, channel, conv, threadId, sha256(text)) so a real-content-change or a
// different destination is NOT a dup. Two dup classes:
//   - rapid_dup: age < CRON_DEDUP_RAPID_MS (60s). Same body twice within a minute is a
//     real duplicate (retry storm, internal loop) regardless of the job's cadence.
//   - tight_loop: age < 0.8 * cadenceMs. A resend arriving well before the next scheduled
//     run is a stuck loop; a resend at ~cadence is a legit scheduled repeat.
// When cadence is unknown (jobId missing, one-shot, sqlite unavailable) we fall back to
// the pre-cadence fixed TTL so behavior can only get safer, not less safe.
const cronDedupSeen = new Map(); // key -> t
const CRON_DEDUP_DEFAULT_TTL_MS = 22 * 60 * 60 * 1000;
const CRON_DEDUP_RAPID_MS = 60 * 1000;
const CRON_DEDUP_CADENCE_RATIO = 0.8;

// cronCadenceMs: jobId -> { cadenceMs, fetchedAt }. 60s TTL is fine — a cadence change
// (edit a cron) is rare and a stale cadence at most defers one dedup decision.
const cronCadenceCache = new Map();
const CRON_CADENCE_TTL_MS = 60 * 1000;
const STATE_DB = join(HOME, "AlfredCode/Alfred-System", "state", "openclaw.sqlite");
let cronCadenceDb = null;
let cronCadenceDbFailed = false;
function openCadenceDb() {
  if (cronCadenceDb) return cronCadenceDb;
  if (cronCadenceDbFailed) return null;
  try {
    if (!existsSync(STATE_DB)) { cronCadenceDbFailed = true; return null; }
    cronCadenceDb = new DatabaseSync(STATE_DB, { readOnly: true });
    return cronCadenceDb;
  } catch { cronCadenceDbFailed = true; return null; }
}
// Returns the cron job's cadence in ms, or null if unknown. Prefers `every_ms` (an
// interval cron); falls back to (next_run_at_ms - last_run_at_ms) which the scheduler
// populates for cron-expression jobs too. Never throws.
export function getCronCadenceMs(jobId, now = Date.now()) {
  if (!jobId) return null;
  const cached = cronCadenceCache.get(jobId);
  if (cached && now - cached.fetchedAt < CRON_CADENCE_TTL_MS) return cached.cadenceMs;
  const db = openCadenceDb();
  if (!db) return null;
  try {
    const row = db.prepare(
      "SELECT job_json, state_json FROM cron_jobs WHERE job_id = ? LIMIT 1"
    ).get(jobId);
    let cadenceMs = null;
    if (row) {
      const job = JSON.parse(row.job_json);
      const state = JSON.parse(row.state_json);
      const everyMs = job?.schedule?.kind === "every" ? job.schedule.everyMs : null;
      if (Number.isFinite(everyMs) && everyMs > 0) cadenceMs = Number(everyMs);
      else if (Number.isFinite(state.nextRunAtMs) && Number.isFinite(state.lastRunAtMs)) {
        const gap = Number(state.nextRunAtMs) - Number(state.lastRunAtMs);
        if (gap > 0) cadenceMs = gap;
      }
    }
    cronCadenceCache.set(jobId, { cadenceMs, fetchedAt: now });
    return cadenceMs;
  } catch { return null; }
}
// Cache: jobId -> { delivery, fetchedAt }
const cronDeliveryCache = new Map();
const CRON_DELIVERY_TTL_MS = 60 * 1000;

// Return the parsed delivery destination for a cron job: { channel, conv, threadId }.
// Reads job_json from the DB; falls back to null on any failure.
export function getCronJobDelivery(jobId, now = Date.now()) {
  if (!jobId) return null;
  const cached = cronDeliveryCache.get(jobId);
  if (cached && now - cached.fetchedAt < CRON_DELIVERY_TTL_MS) return cached.delivery;
  const db = openCadenceDb();
  if (!db) return null;
  try {
    const row = db.prepare("SELECT job_json FROM cron_jobs WHERE job_id = ? LIMIT 1").get(jobId);
    if (!row) { cronDeliveryCache.set(jobId, { delivery: null, fetchedAt: now }); return null; }
    const job = JSON.parse(row.job_json);
    const d = job?.delivery;
    if (!d || d.mode === "none" || d.mode === "webhook") {
      cronDeliveryCache.set(jobId, { delivery: null, fetchedAt: now });
      return null;
    }
    let raw = String(d.to ?? "").trim();
    // Strip channel prefix (e.g. "telegram:-100123")
    const CHANNELS = ["telegram","whatsapp","slack","discord","matrix","imessage"];
    let ch = String(d.channel ?? "").trim().toLowerCase();
    for (const c of CHANNELS) {
      if (raw.toLowerCase().startsWith(c + ":")) { raw = raw.slice(c.length + 1); if (!ch) ch = c; break; }
    }
    // Extract :topic:N or :N suffix
    let tid = d.threadId != null ? String(d.threadId) : null;
    const topicM = /^(.*):topic:(\d+)$/.exec(raw);
    if (topicM) { raw = topicM[1]; if (!tid) tid = topicM[2]; }
    else { const bareM = /^(.*):(\d+)$/.exec(raw); if (bareM) { raw = bareM[1]; if (!tid) tid = bareM[2]; } }
    const delivery = { channel: ch || "telegram", conv: raw, threadId: tid };
    cronDeliveryCache.set(jobId, { delivery, fetchedAt: now });
    return delivery;
  } catch { return null; }
}

// Returns true when (channel, conv, threadId) matches the cron job's own delivery target.
// This is the authoritative check: a cron may only post to the destination it was
// configured with — not to any other group, even if that group is on the allowlist.
export function isCronOwnDeliveryTarget(jobId, { channel, conv, threadId }) {
  const target = getCronJobDelivery(jobId);
  if (!target) return false;
  const ch  = String(channel  ?? "").trim().toLowerCase() || "telegram";
  const c   = String(conv     ?? "").trim();
  const t   = String(threadId ?? "").trim();
  const tc  = target.channel.toLowerCase();
  const tc2 = target.conv;
  const tt  = target.threadId ?? null;
  if (tc !== ch || tc2 !== c) return false;
  // Thread match: if job has a threadId, outbound must match; if job has none, any threadId is OK.
  if (tt != null && tt !== "" && t !== "" && String(tt) !== t) return false;
  return true;
}

function cronDedupKey({ sessionKey, channel, conv, threadId, content }) {
  const jobId = parseCronSessionKey(sessionKey) || "unknown";
  const body = String(content ?? "");
  const h = createHash("sha256").update(body).digest("hex").slice(0, 16);
  return `${jobId}:${channel ?? ""}:${conv ?? ""}:${threadId ?? ""}:${h}`;
}
// Check whether this send is a repeat of one already sent by the same cron to the same
// destination. Does NOT mutate — call cronDedupRecord after the send is judged allowed
// to stamp the fingerprint.
export function cronDedupCheck({ sessionKey, channel, conv, threadId, content, sameAttemptCronDedup }, cfg, now = Date.now()) {
  if (sameAttemptCronDedup === true) return { isDup: false, key: null, ageMs: null, cadenceMs: null, dupReason: null };
  const jobId = parseCronSessionKey(sessionKey);
  if (!jobId) return { isDup: false, key: null, ageMs: null, cadenceMs: null, dupReason: null };
  const k = cronDedupKey({ sessionKey, channel, conv, threadId, content });
  const prev = cronDedupSeen.get(k);
  const cadenceMs = getCronCadenceMs(jobId, now);
  if (prev == null) return { isDup: false, key: k, ageMs: null, cadenceMs, dupReason: null };
  const age = now - prev;
  if (age < CRON_DEDUP_RAPID_MS) return { isDup: true, key: k, ageMs: age, cadenceMs, dupReason: "rapid_dup" };
  if (Number.isFinite(cadenceMs) && cadenceMs > 0) {
    if (age < CRON_DEDUP_CADENCE_RATIO * cadenceMs) return { isDup: true, key: k, ageMs: age, cadenceMs, dupReason: "tight_loop" };
    return { isDup: false, key: k, ageMs: age, cadenceMs, dupReason: null };
  }
  // Cadence unknown — fall back to legacy fixed-window TTL so behavior doesn't regress.
  const ttl = Number.isFinite(cfg?.cronDedupTtlMs) ? cfg.cronDedupTtlMs : CRON_DEDUP_DEFAULT_TTL_MS;
  if (age > ttl) { cronDedupSeen.delete(k); return { isDup: false, key: k, ageMs: age, cadenceMs: null, dupReason: null }; }
  return { isDup: true, key: k, ageMs: age, cadenceMs: null, dupReason: "legacy_ttl" };
}
export function cronDedupRecord({ sessionKey, channel, conv, threadId, content }, now = Date.now()) {
  const jobId = parseCronSessionKey(sessionKey);
  if (!jobId) return;
  const k = cronDedupKey({ sessionKey, channel, conv, threadId, content });
  cronDedupSeen.set(k, now);
  if (cronDedupSeen.size > 5000) {
    const ttl = 24 * 60 * 60 * 1000;
    for (const [mk, t] of cronDedupSeen) if (now - t > ttl) cronDedupSeen.delete(mk);
  }
}

// Cron-dedup early-gate (2026-09-16). The primary automation carve-out at the
// bottom of the isReply block runs cronDedupCheck+Record, but the reply_quote
// and synced-guard fast paths early-return BEFORE that runs — so a cron
// watchdog re-fire with a fresh run:<uuid> can ride reply_quote and skip dedup
// (911-Deploy-Live 2026-09-15 03:33/03:34 was this class). Call this at each
// early-return site to close the hole; NOP on non-automation sessions so
// human reply-quotes stay on the fast path.
export function cronDedupGateEarly(ctx, cfg, now = Date.now()) {
  if (!isAutomationSession(ctx.sessionKey, now)) return null;
  const dedup = cronDedupCheck(ctx, cfg, now);
  const shadow = cfg.automationScopeShadowMode !== false;
  if (dedup.isDup) {
    logLine({
      event: "cron_dedup_detect", via: "reply_quote_early",
      channel: ctx.channel, conv: ctx.conv, threadId: ctx.threadId,
      sessionKey: ctx.sessionKey, jobId: parseCronSessionKey(ctx.sessionKey),
      ageMs: dedup.ageMs, cadenceMs: dedup.cadenceMs, dupReason: dedup.dupReason, shadow,
    });
    if (!shadow) return { allow: false, reason: "cron_dedup_block", dryRun: !!cfg.dryRun };
  }
  if (!ctx.deferCronDedup) cronDedupRecord(ctx, now);
  return null;
}

function isAllowlisted(cfg, channel, conv, thread, key) {
  if (!cfg.allowlistThreads.length) return false;
  return [key, String(conv), `${conv}:${String(thread ?? "")}`, `${channel}:${conv}`]
    .some((c) => cfg.allowlistThreads.includes(c));
}
function underRateCap(key, cfg, now) {
  const arr = (unsolicitedSends.get(key) || []).filter((t) => now - t < 60 * 60 * 1000);
  unsolicitedSends.set(key, arr);
  return arr.length < cfg.rateLimitPerHour;
}
function recordUnsolicited(key, now) {
  const arr = unsolicitedSends.get(key) || []; arr.push(now); unsolicitedSends.set(key, arr);
}

// Pure decision. NEVER throws. Returns { allow, reason, dryRun }.
// sessionKey lets a send be matched to an automation turn (trigger-6). topicName,
// when available on the send path, lets the expense-topic standing rule
// (trigger-9) fire even without a recent inbound.
export function decide({ channel, conv, threadId, content, sessionKey, runId, topicName, isReply, replyTo, quoteText, probe, enforceHoldNarration, senderId, verifiedAutomation, sameAttemptCronDedup, sameAttemptRateReservation, deferCronDedup }, now = Date.now()) {
  try {
    const cfg = readConfig();
    if (!cfg.enabled) return { allow: true, reason: "guard_disabled", dryRun: cfg.dryRun };
    // Silence fix (Sami msg 2156): a no-target send lands here with an empty conv, so
    // EVERY conv-keyed check below (window lookup key, rate cap key, standing allowlist,
    // dm/expense/synced) would miss and falsely block a solicited reply. Derive the
    // routing from the turn's sessionKey and fix conv/channel/threadId ONCE, up top, so
    // all downstream keys use the corrected conv — nothing else has to special-case the
    // empty conv. Only applies when the primary target was actually absent.
    if ((conv == null || conv === "") && sessionKey) {
      const sk = parseSessionKey(sessionKey);
      if (sk && sk.conv) {
        channel = sk.channel || channel;
        conv = sk.conv;
        if (threadId == null || threadId === "") threadId = sk.threadId;
        logLine({ event: "conv_from_session", via: "decide", sessionKey, derivedConv: conv, derivedThreadId: threadId ?? null });
      }
    }
    if (cfg.onlyChannels.length && !cfg.onlyChannels.includes(channel))
      return { allow: true, reason: "out_of_scope_channel", dryRun: cfg.dryRun };

    if (looksLikeHelperStatusLeak(content)) {
      logLine({
        event: "helper_status_detect", via: "decide", channel, conv, threadId,
        preview: String(content ?? "").slice(0, 140),
      });
      return { allow: false, reason: "helper_status_blocked", dryRun: cfg.dryRun };
    }

    if (looksLikeProviderErrorLeak(content)) {
      logLine({
        event: "provider_error_detect", via: "decide", channel, conv, threadId,
        preview: String(content ?? "").slice(0, 140),
      });
      return { allow: false, reason: "provider_error_blocked", dryRun: cfg.dryRun };
    }

    // Fix A (Sami msg 2325): hold-narration content NET. Runs before the routing/
    // window allows so it inspects the outbound content of EVERY in-scope send, no
    // matter which allow path would otherwise fire. Shadow-first for the GLOBAL path:
    // log the detect and fall through unchanged; when holdNarrationShadowMode is
    // flipped to false, an outbound whose body reads as hold/observer narration is
    // blocked even inside an open solicited window. Sits behind Fix B (which already
    // stops the relay path), so in practice this only bites the explicit message()
    // tool path once enforced.
    //
    // LEAK-SAFETY DEVIATION (Sami msg 2332 ledger): the commitment-ledger resend path
    // calls decide() with enforceHoldNarration:true. That path re-delivers end-of-turn
    // text through the gated send, so if it inherited the GLOBAL shadow it would replay
    // the exact 2026-07-18 "Holding. That's Sami and DRO..." leak. So the ledger resend
    // hard-blocks hold-narration NOW even while the global flag stays shadow — the ledger
    // must never be a new leak channel. The global message()-tool path is unaffected and
    // stays shadow as Sami specified, until a daily review shows zero false catches.
    if (looksLikeHoldNarration(content)) {
      const enforce = cfg.holdNarrationShadowMode === false || enforceHoldNarration === true;
      logLine({
        event: "hold_narration_detect", via: "decide", channel, conv, threadId,
        preview: String(content ?? "").slice(0, 140), shadow: !enforce,
        enforceHoldNarration: enforceHoldNarration === true,
        matchClass: "enforce", // patterns 1 or 3 (leak signature)
      });
      if (enforce) return { allow: false, reason: "hold_narration_blocked", dryRun: cfg.dryRun };
    } else if (looksLikeHoldNarrationShadow(content)) {
      // Patterns 2, 4-8 — log-only class. Graduate individually if daily review
      // shows real leak catches with zero false blocks on status posts.
      logLine({
        event: "hold_narration_shadow_detect", via: "decide", channel, conv, threadId,
        preview: String(content ?? "").slice(0, 140), shadow: true,
        matchClass: "shadow", // patterns 2, 4-8 (broader, false-positive prone)
      });
    }

    // The send path rarely carries the topic title; resolve it from the inbound-built
    // threadId->title cache so topic/expense allowlists can fire outbound.
    const tn = topicName || lookupTopicName(channel, conv, threadId, now);

    // Alfred-originated guest thread (Fio 2026-10-12): Alfred started this conversation,
    // so guest-bridge traffic here is his to carry forward (checked in the guest gates).
    const originated = cfg.originatedGuestReplyAllow === true && isOriginatedThread({ channel, conv, threadId }, now, cfg);

    // Standing allows that do not depend on a recent inbound.
    if (isReply) {
      // Rule 8: a reply-quote is only solicited if its PARENT was directed at
      // Alfred. If the parent carries the ⭑ WA-sync marker and was NOT addressed
      // to Alfred, it is human<->guest bridge traffic — Alfred is jumping in.
      const parent = lookupParent(channel, conv, replyTo, now);
      // Star-parent scope (Sami 2026-07-12): a bridged guest line posts from Alfred's
      // own account, so its parent record is self:true with NO hasStar and the ⭑ marker
      // survives only in this reply's echoed quoteText. The existing guestSync rule
      // (parent.hasStar) can't see it, and replyQuoteQualifies(self)=true would let the
      // reply ride through as solicited. Catch it: a ⭑ in quoteText means the parent is
      // guest-bridge traffic regardless of sender account, so the reply does NOT address
      // Alfred. Only fires when a parent is on record but was neither ⭑-flagged nor
      // addressed (the null-parent case is already handled by the quoteText backup
      // below). Shadow-first: log and fall through until we flip the flag to enforce.
      const quoteStar = quoteText != null && quoteText !== "" && hasGuestSyncMarker(quoteText);
      const parentFlagsGuest = parent ? (parent.hasStar && !parent.addressed) : false;
      if (originated && (quoteStar || parentFlagsGuest || (!parent && quoteText != null && quoteText !== "" && hasGuestSyncMarker(quoteText)))) {
        logLine({ event: "originated_guest_reply_allow", via: "decide", channel, conv, threadId, replyTo: replyTo ?? null });
        return { allow: true, reason: "alfred_originated_guest_reply", dryRun: cfg.dryRun };
      }
      if (quoteStar && !!parent && !parentFlagsGuest && parent.addressed !== true) {
        logLine({
          event: "star_parent_scope_detect", via: "decide", channel, conv, threadId,
          replyTo: replyTo ?? null, parentSelf: !!parent.self, shadow: cfg.starParentScopeShadowMode,
        });
        if (!cfg.starParentScopeShadowMode) return { allow: false, reason: "star_parent_guest_reply", dryRun: cfg.dryRun };
      }
      let guestSync = false;
      if (parent) guestSync = parent.hasStar && !parent.addressed;
      // Backup signal only when the parent is not in the map: the send's own
      // quoteText echoes the parent, so a ⭑ there implies a guest-sync parent.
      else if (quoteText != null && quoteText !== "") guestSync = hasGuestSyncMarker(quoteText);
      if (guestSync) {
        if (parent && parent.ownerBridge === true) {
          logLine({
            event: "owner_bridge_guestsync_detect", via: "decide", channel, conv, threadId,
            replyTo: replyTo ?? null,
          });
          return { allow: true, reason: "owner_bridge_guest_sync_reply", dryRun: cfg.dryRun };
        }
        logLine({
          event: "guest_sync_detect", via: "decide", channel, conv, threadId,
          replyTo: replyTo ?? null, parentKnown: !!parent,
          shadow: cfg.guestSyncShadowMode,
        });
        if (!cfg.guestSyncShadowMode) return { allow: false, reason: "guest_sync_reply", dryRun: cfg.dryRun };
        return { allow: true, reason: "reply_quote_guest_sync_shadow", dryRun: cfg.dryRun };
      }
      // Path 2: a quote-reply to a COMMAND message is not "solicited" — the command
      // runs in the prod bot, it is not Alfred being addressed. shadow logs the
      // would-block but still allows. When enforced, DON'T auto-allow here: fall
      // through so expense_topic/automation/allowlist can still legitimately allow,
      // and only a truly unsolicited command-reply hits unsolicited_not_addressed.
      if (parent && parent.isCommand) {
        logLine({
          event: "command_reply_detect", via: "decide", channel, conv, threadId,
          replyTo: replyTo ?? null, shadow: cfg.commandWindowShadowMode,
        });
        if (cfg.commandWindowShadowMode) return { allow: true, reason: "reply_quote_command_shadow", dryRun: cfg.dryRun };
      } else {
        const forumHumanReply = cfg.forumHumanReplyQuoteOpensWindow === true
          && threadId != null && threadId !== ""
          && !!parent
          && parent.addressed !== true
          && parent.self !== true
          && parent.hasStar !== true
          && parent.synthetic !== true;
        if (forumHumanReply) {
          logLine({
            event: "forum_human_replyquote_detect", via: "decide", channel, conv, threadId,
            replyTo: replyTo ?? null,
          });
          return { allow: true, reason: "forum_reply_quote_human", dryRun: cfg.dryRun };
        }
        // reply-quote scope: a quote only auto-allows when its parent is Alfred's own
        // message OR was addressed to Alfred. A quote to a human<->human message (the
        // 19:15 Brenda bypass) or an unknown parent must NOT ride the quote to allow;
        // it falls through to the normal gate. shadow keeps the old default-allow.
        if (replyQuoteQualifies(parent)) {
          // Synced/self guard (Sami msg 2273): the relay path marks a bridged guest line
          // self:true, so a reply to a guest would ride replyQuoteQualifies(self). Reject
          // when the parent is stamped ⭑ (guest bridge) or the send's own quoteText echoes
          // a ⭑. Shadow-first: log synced_replyquote_rejected and keep the old allow until
          // enforced; when enforced, fall through to the normal gate instead of auto-allow.
          const syncedParent = !!(parent && parent.hasStar)
            || (quoteText != null && quoteText !== "" && hasSyncSignal(quoteText));
          if (syncedParent) {
            logLine({
              event: "synced_replyquote_rejected", via: "decide", channel, conv, threadId,
              replyTo: replyTo ?? null, parentSelf: parent ? !!parent.self : null,
              parentHasStar: parent ? !!parent.hasStar : null, shadow: cfg.syncedGuardShadowMode,
            });
            if (cfg.syncedGuardShadowMode) {
              const dup = cronDedupGateEarly({ sessionKey, channel, conv, threadId, content, sameAttemptCronDedup, deferCronDedup }, cfg, now);
              if (dup) return dup;
              return { allow: true, reason: "reply_quote", dryRun: cfg.dryRun };
            }
            // enforced: do not auto-allow here; fall through to the normal gate.
          } else {
            const dup = cronDedupGateEarly({ sessionKey, channel, conv, threadId, content, sameAttemptCronDedup, deferCronDedup }, cfg, now);
            if (dup) return dup;
            return { allow: true, reason: "reply_quote", dryRun: cfg.dryRun };
          }
        }
        logLine({
          event: "replyquote_scope_detect", via: "decide", channel, conv, threadId,
          replyTo: replyTo ?? null, parentKnown: !!parent, shadow: cfg.replyQuoteScopeShadowMode,
        });
        if (cfg.replyQuoteScopeShadowMode) {
          const dup = cronDedupGateEarly({ sessionKey, channel, conv, threadId, content, sameAttemptCronDedup, deferCronDedup }, cfg, now);
          if (dup) return dup;
          return { allow: true, reason: "reply_quote", dryRun: cfg.dryRun };
        }
        // enforced: no default-allow — drop through to automation/synced/allowlist/window.
      }
    }
    // Automation carve-out (2026-09-07): a cron-turn send is legit only when its
    // destination is on the explicit allowlist AND the (jobId,dest,body) tuple is not
    // a same-day repeat. Shadow-first via cfg.automationScopeShadowMode: log the two
    // detects but keep the legacy blanket-allow until we flip the flag.
    if (verifiedAutomation === true || isAutomationSession(sessionKey, now)) {
      const jobId = parseCronSessionKey(sessionKey);
      // Primary: allow only if this destination is the cron's OWN registered delivery target.
      const ownTarget = jobId ? isCronOwnDeliveryTarget(jobId, { channel, conv, threadId }) : false;
      // Fallback: allowlist for crons whose delivery target can't be resolved from the DB
      // (one-shot, mode:none, or DB unavailable).
      const inAllowlist = !ownTarget && isCronDestinationAllowlisted({ channel, conv, threadId }, cfg);
      const inScope = ownTarget || inAllowlist;
      const dedup   = cronDedupCheck({ sessionKey, channel, conv, threadId, content, sameAttemptCronDedup, deferCronDedup }, cfg, now);
      const shadow  = cfg.automationScopeShadowMode !== false;
      if (!inScope) {
        logLine({
          event: "automation_scope_detect", via: "decide", channel, conv, threadId,
          sessionKey, jobId, ownTarget, inAllowlist, shadow,
        });
      }
      if (dedup.isDup) {
        logLine({
          event: "cron_dedup_detect", via: "decide", channel, conv, threadId,
          sessionKey, jobId,
          ageMs: dedup.ageMs, cadenceMs: dedup.cadenceMs, dupReason: dedup.dupReason, shadow,
        });
      }
      if (shadow) {
        // Shadow: keep the legacy blanket allow. Still stamp the dedup fingerprint so a
        // second same-day repeat surfaces as cron_dedup_detect on its own row.
        if (!deferCronDedup) cronDedupRecord({ sessionKey, channel, conv, threadId, content }, now);
        return { allow: true, reason: "automation", dryRun: cfg.dryRun };
      }
      // Enforce: own-delivery-target (or allowlist fallback) wins the fast allow;
      // a dup blocks; anything else falls through so the normal gates decide.
      if (dedup.isDup) return { allow: false, reason: "cron_dedup_block", dryRun: cfg.dryRun };
      if (inScope) {
        if (!deferCronDedup) cronDedupRecord({ sessionKey, channel, conv, threadId, content }, now);
        return { allow: true, reason: ownTarget ? "cron_own_target" : "automation", dryRun: cfg.dryRun };
      }
      // #103A (DRO 2026-10-28, msg 582 in -1004342097833 topic 418): a verified
      // heartbeat delivery (incl. exec-completion wakes) into a non-allowlisted group
      // is never an answer to a human. It must not borrow an owner's recent chat
      // window and pass as "solicited". AGENTS.md: heartbeats never post into groups.
      if (verifiedAutomation === true && String(runId ?? "").startsWith("heartbeat:") && !isDm(conv)) {
        logLine({ event: "heartbeat_group_block", via: "decide", channel, conv, threadId, sessionKey, runId });
        return { allow: false, reason: "heartbeat_group_unprompted", dryRun: cfg.dryRun };
      }
      // Not in scope: fall through to the normal decision path.
    }
    if (isDm(conv)) return { allow: true, reason: "dm", dryRun: cfg.dryRun };

    // FSC initiate exemption (DRO + Fiorella authorized 2026-09-14): a plain-text FSC
    // outreach comment into an explicitly-designated guest-synced thread is a sanctioned
    // initiate, so allow it BEFORE rule (e) / the unsolicited gate below. Per-thread only:
    // every other guest bridge still hits rule (e). Reversible via config array.
    {
      const fscKey = threadKey(channel, conv, threadId);
      if (cfg.allowlistInitiateThreadKeys.includes(fscKey)) {
        logLine({ event: "fsc_initiate_allow", via: "decide", channel, conv, threadId });
        return { allow: true, reason: "fsc_initiate_allow", dryRun: cfg.dryRun };
      }
    }

    // Rule (e): never INITIATE into a guest-synced thread. Reaches here only for a
    // NON-reply send (the isReply branch returns above) that is not automation/DM.
    // If the thread has recent ⭑ WA-sync history and Alfred was not explicitly
    // NAME-addressed in a live window, this is Alfred barging into a human<->guest
    // bridge. shadow logs + falls through to the normal decision; enforce blocks.
    if (originated && isSyncedThread({ channel, conv, threadId }, now)) {
      logLine({ event: "originated_guest_continue_allow", via: "decide", channel, conv, threadId });
      return { allow: true, reason: "alfred_originated_guest_continue", dryRun: cfg.dryRun };
    }
    if (isSyncedThread({ channel, conv, threadId }, now)) {
      const last0 = lastAddressed.get(threadKey(channel, conv, threadId));
      const last0T = last0 && typeof last0 === "object" ? last0.t : last0;
      const last0Trig = last0 && typeof last0 === "object" ? last0.trigger : null;
      const nameAddressed = (last0Trig === "name" || last0Trig === "mention") && last0T != null && (now - last0T <= cfg.windowMinutes * 60 * 1000);
      if (!nameAddressed) {
        logLine({
          event: "guest_initiate_detect", via: "decide", channel, conv, threadId,
          shadow: cfg.guestInitiateShadowMode,
        });
        if (!cfg.guestInitiateShadowMode) return { allow: false, reason: "guest_sync_initiate", dryRun: cfg.dryRun };
      }
    }
    if (isExpenseTopic(tn, cfg)) return { allow: true, reason: "expense_topic", dryRun: cfg.dryRun };
    // Fix #2: conv-level standing allowlist. SHADOW keeps the legacy unconditional
    // allow (the leak). ENFORCED, it no longer short-circuits — `standing` is carried
    // to the gate below, where it exempts ONLY the rate cap (window/addressed checks
    // above still ran; rapid-fire runs in the separate index.js hook).
    const standing = isStandingAllowlisted({ conv, threadId, topicName: tn }, cfg);
    if (standing && cfg.standingScopeShadowMode) {
      logLine({ event: "standing_scope_detect", via: "decide", channel, conv, threadId, shadow: true });
      return { allow: true, reason: "standing_allowlist", dryRun: cfg.dryRun };
    }

    const key = threadKey(channel, conv, threadId);
    pruneAddressed(now);

    const last = lastAddressed.get(key);
    const lastT = last && typeof last === "object" ? last.t : last;
    const lastTrigger = last && typeof last === "object" ? last.trigger : null;
    logLine({
      event: "decide_key", lookupKey: key, hasMatch: last != null,
      ageMs: lastT != null ? now - lastT : null, trigger: lastTrigger,
      knownKeys: Array.from(lastAddressed.keys()).slice(0, 8),
    });
    if (lastT && now - lastT <= cfg.windowMinutes * 60 * 1000) {
      // Path 1: a bare command opened this window. A command runs in the prod bot
      // and must NOT grant Alfred a chat window. shadow logs the would-block but
      // still treats it as solicited; when enforced, fall through to allowlist/block.
      if (lastTrigger === "command") {
        logLine({
          event: "command_window_detect", via: "decide", channel, conv, threadId,
          shadow: cfg.commandWindowShadowMode,
        });
        if (cfg.commandWindowShadowMode) return { allow: true, reason: "solicited_command_shadow", dryRun: cfg.dryRun };
      } else {
        // Rule g free half: the window is addresser-scoped. Stay "solicited" only if
        // the latest inbound addressed Alfred or is the same addresser continuing.
        const li = latestInbound(key, now);
        const windowAddresser = last && typeof last === "object" ? last.senderId : null;
        if (!windowScopeOk(li, windowAddresser)) {
          // Cause-3 leniency: an active participant continuing the live exchange keeps the
          // window solicited without a re-@mention. Shadow-first — logs the would-allow and
          // does NOT change the verdict until windowRefreshShadowMode is flipped off.
          const refresh = windowRefreshOk(li);
          // Synced/self guard (Sami msg 2273): if the latest inbound is Alfred's OWN
          // bridged traffic, it is not a real participant and must not refresh the window.
          // Shadow-first: log synced_refresh_rejected and (only when enforced) strip the
          // refresh so this falls through to the window_scope block instead of allowing.
          const synced = syncedInbound(li);
          if (refresh && synced) {
            logLine({
              event: "synced_refresh_rejected", via: "decide", channel, conv, threadId,
              latestSender: li ? li.senderId : null, latestSynced: li ? !!li.synced : null,
              latestSelf: li ? !!li.self : null, shadow: cfg.syncedGuardShadowMode,
            });
          }
          const refreshEff = refresh && !(synced && !cfg.syncedGuardShadowMode);
          logLine({
            event: "windowscope_detect", via: "decide", channel, conv, threadId,
            windowAddresser, latestSender: li ? li.senderId : null,
            latestAddressed: li ? li.addressed : null, shadow: cfg.windowScopeShadowMode,
            refreshWouldAllow: refreshEff, refreshShadow: cfg.windowRefreshShadowMode,
          });
          if (refreshEff && !cfg.windowRefreshShadowMode) {
            return { allow: true, reason: "solicited_window_refresh", dryRun: cfg.dryRun };
          }
          if (!cfg.windowScopeShadowMode) return { allow: false, reason: "window_scope_not_addressed", dryRun: cfg.dryRun };
        }
        return { allow: true, reason: "solicited", dryRun: cfg.dryRun };
      }
    }

    // `standing` (enforced) exempts ONLY the rate cap here: a would-be unsolicited
    // send becomes a rate-capped allow, never an unconditional one. The legacy
    // allowlistThreads path keeps its own rate-capped behavior.
    if (standing || isAllowlisted(cfg, channel, String(conv), threadId, key)) {
      if (sameAttemptRateReservation === true || underRateCap(key, cfg, now)) {
        // probe (announce-gate shadow, index.js HOOK 4): compute the verdict WITHOUT
        // consuming the shared hourly rate-cap budget, so a shadow probe cannot starve
        // the real before_tool_call gate for the same thread. When enforcing (probe
        // false) an allowed announce IS a real send and correctly consumes the cap.
        if (!probe && sameAttemptRateReservation !== true) recordUnsolicited(key, now);
        return { allow: true, reason: standing ? "standing_allowlist_under_cap" : "allowlisted_under_cap", dryRun: cfg.dryRun };
      }
      return { allow: false, reason: "rate_cap_exceeded", dryRun: cfg.dryRun };
    }

    // Owner-addressed window (Sami msg 2364): LAST resort before the block. The normal
    // thread-keyed window above missed because the inbound (thr=null) and the send
    // (thr=1) hash to different keys. This conv-level, owner-only window catches exactly
    // that: an owner @mention or direct reply-to-Alfred earlier in this conv keeps the
    // follow-up send solicited. Every other gate already ran above, so flipping this to
    // allow does not weaken guest-sync/star-parent/hold-narration/rate-cap enforcement.
    //
    // msg-10632 fix (2026-09-22): the window above only proves an OWNER addressed
    // Alfred SOMETIME in the last windowMinutes — it never checked who is asking
    // THIS turn. A non-owner (e.g. a client/vendor in the same chat) could ask an
    // unrelated question while the window was still fresh from the owner's earlier
    // message, and get an owner-grade candid answer. currentSenderIsOwner requires
    // the sender who opened THIS run (threaded in via decide()'s senderId param,
    // resolved by the caller from stampTurnAddressed/turnAddressedFor — see rules
    // above) to themselves be an owner. A non-owner's turn now falls through to the
    // normal addressed gates (name mention / reply-quote) instead of riding the
    // owner's window. ownerConvKey/ownerAddressedFresh stay conv-level and
    // threadId-agnostic on purpose (Sami msg 2364/978) — do not thread-scope them,
    // see build-2364.test.mjs.
    const owner = ownerAddressedFresh(channel, conv, now, cfg.windowMinutes * 60 * 1000);
    if (owner) {
      const liOwner = latestInbound(key, now);
      const syntheticOwner = !!(liOwner && liOwner.synthetic);
      const currentSenderIsOwner = isOwnerSender(cfg, senderId);
      if (syntheticOwner) {
        logLine({
          event: "owner_synthetic_rejected", via: "decide", channel, conv, threadId,
          ownerSender: owner.senderId, latestSender: liOwner ? liOwner.senderId : null,
        });
      }
      logLine({
        event: "owner_addressed_detect", via: "decide", channel, conv, threadId,
        ownerSender: owner.senderId, ownerVia: owner.via, ageMs: now - owner.t,
        currentSender: senderId != null ? String(senderId) : null, currentSenderIsOwner,
        shadow: cfg.ownerAddressedShadowMode,
      });
      if (!syntheticOwner && currentSenderIsOwner && cfg.ownerAddressedShadowMode !== true) {
        return { allow: true, reason: "solicited_owner_addressed", dryRun: cfg.dryRun };
      }
    }
    // Turn-scoped addressed backup (Silence #77, 2026-09-10). Last check before the
    // block: if agent_turn_prepare recorded this turn's (sessionKey,runId) as opened
    // by an addressed inbound, honor it regardless of the thread-key window miss.
    // Every earlier gate — hold_narration, guest_sync, star_parent, guest_initiate,
    // rate cap, owner_addressed — already ran; this only trades the FINAL block for
    // an allow when we know the turn was solicited. Fallback threadKey match inside
    // turnAddressedFor covers HOOK 4 (message_sending) where sessionKey is absent.
    const turnAddr = turnAddressedFor({ sessionKey, runId, channel, conv, threadId }, now);
    if (turnAddr) {
      logLine({
        event: "turn_addressed_allow", via: "decide", channel, conv, threadId,
        sessionKey: sessionKey ?? null, runId: runId ?? null,
        stampAgeMs: now - turnAddr.ts, stampKey: turnAddr.threadKey,
      });
      return { allow: true, reason: "solicited_turn_addressed", dryRun: cfg.dryRun };
    }
    // Passive thoughts (DRO, Call Sami grp msg 2320, 2026-09-19): in explicitly opted-in
    // conversations Alfred may append ONE value-add reply under a human's comment without
    // being addressed. Strictly scoped: the send must be a real reply (replyTo present)
    // AND the text must OPEN with the configured 🟣 header, so ordinary unsolicited chatter
    // still lands in the unsolicited_not_addressed block below. Shares the same hourly
    // rate-cap budget as allowlisted sends so a runaway model cannot flood a chat.
    const pt = cfg.passiveThoughts || {};
    const ptConvs = Array.isArray(pt.conversationIds) ? pt.conversationIds.map(String) : [];
    if (
      pt.enabled === true &&
      ptConvs.includes(String(conv)) &&
      replyTo != null && String(replyTo) !== "" &&
      String(content ?? "").trimStart().startsWith(pt.header || "🔵")
    ) {
      if (underRateCap(key, cfg, now)) {
        if (!probe) recordUnsolicited(key, now);
        logLine({
          event: "passive_thoughts_allow", via: "decide", channel, conv, threadId,
          replyTo: String(replyTo), preview: String(content ?? "").slice(0, 80),
        });
        return { allow: true, reason: "passive_thoughts_under_cap", dryRun: cfg.dryRun };
      }
      return { allow: false, reason: "passive_thoughts_rate_capped", dryRun: cfg.dryRun };
    }
    return { allow: false, reason: "unsolicited_not_addressed", dryRun: cfg.dryRun };
  } catch (e) {
    return { allow: true, reason: "error_fail_open:" + String(e?.message || e), dryRun: true };
  }
}

// #309A (DRO 2026-10-29, after "6182? What are you supposed to do with those numbers" and "we said we weren't
// going to publish these anymore"): owners can't read Telegram message, topic or group IDs. A reply that names one
// ("message 6182", "msg 1042", "msgs 1053-1056", "topic 3268", "group -1004383395852") gets the ID dropped from the
// prose. Links keep their IDs: anything inside an HTML tag, a markdown link target or a URL is never touched.
const ID_REF_RE = /\b(messages?|msgs?|topics?|threads?)(\s+(?:#|no\.?\s*|id\s*)?)(\d{2,}(?:\s*(?:-|–|\/|,|and|&)\s*\d{2,})*)\b/gi;
const CHAT_ID_RE = /(^|[^\w\/=.:-])(?:(groups?|chats?)\s+)?(-100\d{6,})\b/gi;
function protectSpans(text) {
  const kept = [];
  const masked = text.replace(/<[^>]*>|\]\([^)]*\)|https?:\/\/\S+|tg:\/\/\S+|`[^`]*`/g, (m) => {
    kept.push(m); return `\u0000${kept.length - 1}\u0000`;
  });
  return { masked, restore: (s) => s.replace(/\u0000(\d+)\u0000/g, (_, i) => kept[Number(i)]) };
}
const capitalizeLike = (sample, word) => /^[A-Z]/.test(sample) ? word[0].toUpperCase() + word.slice(1) : word;
export function stripBareTelegramIds(content) {
  const text = String(content ?? "");
  if (!text || !/\d{2,}/.test(text)) return text;
  const { masked, restore } = protectSpans(text);
  let out = masked.replace(ID_REF_RE, (m, noun, _sep, nums, offset, whole) => {
    const lower = noun.toLowerCase();
    const plural = /s$/.test(lower) || /\D\d/.test(nums.replace(/^\d+/, ""));
    const base = lower.startsWith("msg") || lower.startsWith("message") ? "message" : lower.startsWith("topic") ? "topic" : "thread";
    const before = whole.slice(Math.max(0, offset - 12), offset);
    // "in message 6182" / "Message 6182 wasn't" -> "in that message" / "That message wasn't"; an existing
    // determiner ("the message 6182", "this msg 12") just loses the number.
    if (/\b(?:the|this|that|these|those|his|her|their|your|my|our|its)\s+$/i.test(before)) return capitalizeLike(noun, plural ? base + "s" : base);
    return capitalizeLike(noun, plural ? `those ${base}s` : `that ${base}`);
  });
  out = out.replace(CHAT_ID_RE, (m, lead, noun) => `${lead}${noun ? capitalizeLike(noun, "that " + noun.replace(/s$/i, "").toLowerCase()) : "that chat"}`);
  out = restore(out);
  return out;
}

// #416A (DRO 2026-11-02, Bug & Hug Collector topic 6060 "Hyperlink Everything"): every link Alfred shows is a word,
// never a bare URL, and every ticket he mentions ("#B3", "416A") carries its link on the word before its code. The rule
// and its ticket resolver live in the coding bridge (hyperlinks.mjs, subject-links.mjs, render-rules rule 10) and are
// loaded from its live copy; until that copy exists (or if it fails to load) nothing is rewritten. Loading is retried
// at most every 30 s so a guard reloaded before the bridge copy was refreshed still picks it up.
const BRIDGE_LIVE = join(HOME, "AlfredCode/Alfred-System", "live", "alfred-coding-bridge");
let hyperlinkMod = null, subjectLinks = null, hyperlinkLoading = null, hyperlinkTriedAt = 0;
export function loadHyperlinks() {
  if (hyperlinkMod) return Promise.resolve(hyperlinkMod);
  if (hyperlinkLoading && Date.now() - hyperlinkTriedAt < 30000) return hyperlinkLoading;
  hyperlinkTriedAt = Date.now();
  hyperlinkLoading = Promise.all([
    import(pathToFileURL(join(BRIDGE_LIVE, "hyperlinks.mjs")).href),
    import(pathToFileURL(join(BRIDGE_LIVE, "subject-links.mjs")).href).then(m => m.createSubjectLinks(), () => null),
  ]).then(([mod, links]) => { hyperlinkMod = mod; subjectLinks = links; return mod; }).catch(() => null);
  return hyperlinkLoading;
}
loadHyperlinks();
/** Outbound Telegram prose with the 416A rule applied, or the same text when the rule is unavailable. */
export function hyperlinkOutbound(content, { chatId = "" } = {}) {
  const text = String(content ?? "");
  if (!hyperlinkMod) { loadHyperlinks(); return text; }
  try { return hyperlinkMod.hyperlinkProse(text, { resolve: subjectLinks?.resolve ?? null, chatId: String(chatId ?? ""), only: "https" }); }
  catch { return text; }
}
