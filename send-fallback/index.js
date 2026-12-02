import { normalizeDeliveryInference } from "../safety-guardrails/delivery-inference.js";
import { readFileSync, existsSync, appendFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import {
  parseSessionKey,
  extractLastAssistantText,
  shouldRelay,
  looksLikeRecap,
  looksLikeStatusNote,
  inScope,
  countTurnSends,
  projectSlug,
} from "./core.js";
// Shared outbound-spam engine (same rules + addressing state as the
// before_tool_call gate in outbound-spam-guard). Loaded DEFENSIVELY: if rules.js
// is missing or throws at load, send-fallback stays up and relays UNGATED
// (fail-open) rather than crashing (which would reintroduce silent-Alfred).
// NOTE: no top-level await, the gateway plugin loader rejects it. An async IIFE
// assigns the refs once rules.js resolves (a local import, ready long before any
// agent_end fires). Until then the defaults allow (fail-open), so a slow/missing
// rules.js can never crash send-fallback or silence a relay.
// F1: null until the shared engine resolves; rulesLoadFailed latches on import
// failure. rulesGate() below fails CLOSED on either, so a missing/broken rules.js
// holds the plain-text relay instead of sending it ungated (the old fail-OPEN was
// the F1 hole). The primary MCP send path is unaffected, so this never silences
// Alfred, it only holds the un-vetted duplicate relay.
let spamDecide = null;
let spamLog = () => {};
let rulesLoadFailed = false;
(async () => {
  try {
    const mod = await import("../outbound-spam-guard/rules.js");
    if (typeof mod.decide === "function") spamDecide = mod.decide;
    if (typeof mod.logLine === "function") spamLog = mod.logLine;
    if (typeof mod.decide !== "function") rulesLoadFailed = true;
  } catch (e) {
    rulesLoadFailed = true;
    console.error("[send-fallback] outbound-spam rules.js unavailable; relay FAIL-CLOSED:", e?.message || e);
  }
})();

// Shared CONTENT matchers from safety-guardrails, so the Case-A auto-relay path is
// walled by the SAME narration/offers/insert/char-cap rules as the before_tool_call
// MCP-send gate (the gate that never saw plain end-of-turn replies). Unlike the spam
// engine above, the content gate fails OPEN: if these matchers can't load, the relay
// still goes out ungated — a content check must never silence Alfred on its own.
let guardMatchers = null; // { matchNarration, matchOffer, matchInsert, isDevThreadExempt }
let guardCfg = null;      // readGuardConfig() — read fresh per call for live shadow flags
(async () => {
  try {
    const gm = await import("../safety-guardrails/index.js");
    if (typeof gm.matchNarration === "function") {
      guardMatchers = {
        matchNarration: gm.matchNarration, matchOffer: gm.matchOffer,
        matchInsert: gm.matchInsert, isDevThreadExempt: gm.isDevThreadExempt,
        matchSilencePreamble: gm.matchSilencePreamble,
        matchPreambleStrip: gm.matchPreambleStrip,
      };
    }
    if (typeof gm.readGuardConfig === "function") guardCfg = gm.readGuardConfig;
  } catch (e) {
    console.error("[send-fallback] safety-guardrails matchers unavailable; relay content-gate OFF (fail-open):", e?.message || e);
  }
})();

// Pure + exported for unit tests. Runs the shared matchers against the relay text.
// Two-key shadow so the relay path stays consistent with the MCP path and can be
// verified before enforcing: suppress ONLY when the send-fallback master
// (relayContentShadowMode=false) AND the per-rule guardrails flag (e.g.
// narrationShadowMode=false) are BOTH enforcing, and the thread is not dev-exempt.
// Char-cap is measure-only (never suppresses), matching the guardrails gate.
export function contentGate(matchers, gcfg, relayShadow, payload) {
  const out = { suppress: false, rule: null, hit: null, shadow: relayShadow, ruleShadow: null, exempt: false, pathExempt: false, over: null, strip: null, keptBody: null, strippedContent: null };
  if (!matchers || typeof matchers.matchNarration !== "function") return out; // engine missing → no-op (fail-open)
  const text = String(payload?.content ?? "");
  const trimmed = text.trim();
  if (!trimmed) return out;
  const cap = Number(gcfg?.charCap) > 0 ? Number(gcfg.charCap) : 100;
  if (trimmed.length > cap) out.over = trimmed.length;
  const exempt = typeof matchers.isDevThreadExempt === "function"
    ? matchers.isDevThreadExempt(payload?.conv, payload?.threadId, gcfg || {}) : false;
  // Preamble-strip (Sami msg 2189, leaks #7-8) — checked FIRST because it takes
  // precedence over whole-message narration suppression: when a narration lead-in
  // is glued to a real answer, the plain narration rule would match the full text
  // and suppress the ENTIRE send (killing the answer). Instead we split the lead
  // sentence off and (when enforcing) rewrite the relay to the kept body. Shadow-
  // first via preambleStripShadowMode (default true): logs wouldStrip vs keptBody
  // and relays the ORIGINAL text unchanged; enforce sets strippedContent. Dev-thread
  // exemption is overridden like narration (a client-facing preamble leaks even in
  // the dev group), restorable via narrationHonorsDevExempt:true.
  if (typeof matchers.matchPreambleStrip === "function") {
    const ps = matchers.matchPreambleStrip(text);
    if (ps && ps.body) {
      const ruleShadow = gcfg?.preambleStripShadowMode !== false;
      out.rule = "preamble_strip"; out.hit = ps.strip; out.ruleShadow = ruleShadow;
      out.strip = ps.strip; out.keptBody = ps.body;
      const honorExempt = exempt && gcfg?.narrationHonorsDevExempt === true;
      if (honorExempt) { out.exempt = true; return out; }
      if (relayShadow === false && ruleShadow === false) out.strippedContent = ps.body; // enforce: drop preamble, keep answer
      return out;
    }
  }
  const rules = [
    ["narration", matchers.matchNarration(text), gcfg?.narrationShadowMode !== false],
    // silence-preamble (Sami msg 2185, leaks #7-9): terse self-silence notes ("Nothing
    // for me. Silent.") that the narration net misses. Ships shadow-first via its own
    // silencePreambleShadowMode (default true), so it logs on the relay path but never
    // suppresses until flipped — same two-key machinery as narration.
    ["silence_preamble", typeof matchers.matchSilencePreamble === "function" ? matchers.matchSilencePreamble(text) : null, gcfg?.silencePreambleShadowMode !== false],
    ["offer", typeof matchers.matchOffer === "function" ? matchers.matchOffer(text) : null, gcfg?.offersShadowMode !== false],
    ["insert", typeof matchers.matchInsert === "function" ? matchers.matchInsert(text) : null, gcfg?.insertShadowMode !== false],
  ];
  // Relay-path offer scoping (Sami 2138): the "Want me to…" offers that fire on
  // the relay path are tail-offers on solicited replies, not Erick-class uninvited
  // inserts — so offers are measure-only HERE (record, never suppress) while
  // narration+insert stay enforcing. Independent of offersShadowMode, which keeps
  // enforcing on the MCP/tool path. Default true; set false to re-enforce on relay.
  const offerRelayExempt = gcfg?.offerRelayExempt !== false;
  for (const [rule, hit, ruleShadow] of rules) {
    if (!hit) continue;
    out.rule = rule; out.hit = hit; out.ruleShadow = ruleShadow;
    if (rule === "offer" && offerRelayExempt) { out.pathExempt = true; continue; } // relay-path scope: record, don't suppress; let narration/insert still fire
    // Dev-thread exemption is honored for offer/insert but NOT narration on the
    // relay path (Sami 2146): a "holding silent / not addressed to me" auto-relay
    // is spam even in the dev group -1003547617051, and the conv-level exemption
    // was letting it through regardless of relayContentShadowMode. Safe to override
    // because this gate ONLY fires on zero-source-send turns — an intentional
    // dev-thread discussion of narration goes out as a source send and never reaches
    // here. Toggle with narrationHonorsDevExempt:true to restore old behavior.
    const honorExempt = exempt && !((rule === "narration" || rule === "silence_preamble") && gcfg?.narrationHonorsDevExempt !== true);
    if (honorExempt) { out.exempt = true; return out; } // matched but exempt → never suppress
    out.suppress = (relayShadow === false) && (ruleShadow === false);
    return out;
  }
  return out;
}

// F1 gate: decide whether the plain-text relay may go out. Fails CLOSED (relay:false,
// dryRun:false) when the spam engine is unavailable so an un-vetted relay is never
// sent. Otherwise defers to decide(). Pure + exported for unit tests.
export function rulesGate(decideFn, loadFailed, payload) {
  if (loadFailed || typeof decideFn !== "function") {
    return { relay: false, reason: "rules_unavailable_failclosed", dryRun: false, guard: null };
  }
  const guard = decideFn(payload);
  return { relay: guard.allow, reason: guard.reason, dryRun: guard.dryRun, guard };
}

const HOME = process.env.HOME || "";
const DIR = join(HOME, "AlfredCode/Alfred-System", "extensions", "send-fallback");
const CONFIG_FILE = join(DIR, "config.json");
const LOG_FILE = join(DIR, "fallback-log.jsonl");

// Commitment ledger (Sami msg 2332). A no-send turn whose end-of-turn text still
// clears the FULL gated send path (open window + not hold-narration + not rate-
// capped) is a genuine reply Alfred wrote as prose but forgot to route through
// message(). Fix B alone dropped 2 such replies in 70 min (2026-07-18). The ledger
// records that commitment BEFORE the resend and clears it ONLY on an ALLOWED
// delivery, so a forgotten reply is never silently lost. Append-only JSONL: a
// ledger_entry row is the open commitment, a ledger_cleared row (same ledgerId,
// written from deliver()'s success callback) settles it. A pending entry with no
// matching cleared row = a reply the gated path accepted but the transport failed
// to deliver — visible for follow-up, never a silent drop.
const LEDGER_FILE = join(DIR, "commitment-ledger.jsonl");
let ledgerSeq = 0;
function newLedgerId() {
  ledgerSeq = (ledgerSeq + 1) % 1e6;
  return `L-${Date.now().toString(36)}-${process.pid}-${ledgerSeq}`;
}
function appendLedger(obj) {
  const id = obj.ledgerId || newLedgerId();
  try {
    appendFileSync(LEDGER_FILE, JSON.stringify({ t: new Date().toISOString(), ledgerId: id, ...obj }) + "\n", "utf-8");
  } catch (e) {
    // Never throw from the ledger writer; surface it in the fallback log instead.
    logLine({ event: "error", via: "ledger", error: String(e?.message || e) });
  }
  return id;
}

// Per-run accounting, keyed by runId. Pruned by age / cleared at agent_end.
// CLI backend does NOT fire after_tool_call (tool calls run inside the CLI
// subprocess), so source-send detection comes from the message_sent hook,
// which fires for every outbound and carries { to, success, sessionKey, runId }.
const runs = new Map();
const RUN_TTL_MS = 10 * 60 * 1000;
// Source ownership is claimed before any relay, so a repeated hook cannot
// re-dispatch after its transient send accounting is cleared. Core inbound
// receipts remain responsible for replay protection across process restarts.
const handledAgentEnds = new Map();
const HANDLED_END_TTL_MS = 24 * 60 * 60 * 1000;
const HANDLED_END_MAX = 4096;

const DEFAULT_CONFIG = { enabled: true, dryRun: true, onlyTopics: [], relayContentShadowMode: true };

// Captured at register() time: the trusted in-process runtime + gateway config.
// deliver() uses runtime.channel.outbound.loadAdapter("telegram") to send via
// the gateway's OWN outbound adapter (same in-process path the MCP message tool
// uses) instead of shelling out to `openclaw message send`. The CLI subprocess
// could not resolve groups absent from the telegram.groups directory (e.g. the
// Apple group), so it failed "Unknown target"; the in-process adapter resolves
// any chat the bot can reach, with no per-group config entry.
let pluginRuntime = null;
let pluginConfigRef = null;

function readConfig(ctxConfig) {
  let cfg = { ...DEFAULT_CONFIG };
  if (existsSync(CONFIG_FILE)) {
    try {
      const fileCfg = JSON.parse(readFileSync(CONFIG_FILE, "utf-8"));
      cfg = { ...cfg, ...fileCfg };
    } catch (e) {
      console.error("[send-fallback] bad config.json, using defaults:", e?.message);
    }
  }
  if (ctxConfig && typeof ctxConfig === "object") cfg = { ...cfg, ...ctxConfig };
  if (!Array.isArray(cfg.onlyTopics)) cfg.onlyTopics = [];
  return cfg;
}

function pruneRuns() {
  const now = Date.now();
  for (const [k, v] of runs) if (now - v.ts > RUN_TTL_MS) runs.delete(k);
  for (const [k, ts] of handledAgentEnds) if (now - ts > HANDLED_END_TTL_MS) handledAgentEnds.delete(k);
  while (handledAgentEnds.size > HANDLED_END_MAX) handledAgentEnds.delete(handledAgentEnds.keys().next().value);
}

function getRun(runId) {
  let r = runs.get(runId);
  if (!r) {
    r = { sends: [], ts: Date.now() };
    runs.set(runId, r);
  }
  r.ts = Date.now();
  return r;
}

function logLine(obj) {
  try {
    appendFileSync(LOG_FILE, JSON.stringify({ t: new Date().toISOString(), ...obj }) + "\n", "utf-8");
  } catch { /* best effort */ }
}

// Did a recorded outbound go to this turn's source chat?
function sendMatchesSource(send, sk, turnSessionKey) {
  if (!send || !send.success) return false;
  if (send.sessionKey && turnSessionKey && send.sessionKey === turnSessionKey) return true;
  const sentSk = parseSessionKey(send.sessionKey);
  if (sentSk && sk && String(sentSk.chatId) === String(sk.chatId)) return true;
  if (send.to != null && sk?.chatId && String(send.to).includes(String(sk.chatId))) return true;
  return false;
}

// Compact view of the turn transcript for diagnostics: roles + block types +
// any message-tool actions visible in the transcript (to settle react detection).
function summarizeMessages(messages) {
  if (!Array.isArray(messages)) return null;
  return messages.map((m) => {
    const role = m?.role || m?.message?.role || m?.type || "?";
    const content = m?.content != null ? m.content : m?.message?.content;
    if (typeof content === "string") return { role, ctype: "string", len: content.length };
    if (Array.isArray(content)) {
      const blocks = content.map((b) => {
        if (!b || typeof b !== "object") return { t: typeof b };
        const o = { t: b.type };
        if (b.type === "tool_use") { o.name = b.name; if (b.input && b.input.action) o.action = b.input.action; if (b.input && b.input.target) o.target = b.input.target; }
        if (b.type === "text" && typeof b.text === "string") o.len = b.text.length;
        return o;
      });
      return { role, ctype: "array", blocks };
    }
    return { role, ctype: typeof content };
  });
}

// In-process delivery via the gateway's own Telegram outbound adapter. MUST NOT
// block the gateway event loop. Two properties keep it non-blocking:
//   1. Fire-and-forget: the agent_end hook calls deliver() and returns at once;
//      the actual send runs in a detached async IIFE, never awaited by the hook.
//   2. The telegram adapter's deliveryMode is "direct" -> sendText() hits the
//      Telegram Bot API over HTTPS directly. It does NOT re-enter this gateway
//      over WS, so there is no re-entrancy stall like the old CLI-subprocess path
//      (which called `openclaw message send` back into this gateway and could
//      deadlock the loop). await here only yields; the loop stays free.
function deliver(chatId, threadId, text, meta) {
  logLine({ event: "relay_dispatched", ...meta });
  (async () => {
    try {
      const loadAdapter = pluginRuntime?.channel?.outbound?.loadAdapter;
      if (typeof loadAdapter !== "function") {
        throw new Error("in-process outbound adapter unavailable (runtime not captured)");
      }
      const adapter = await loadAdapter("telegram");
      if (!adapter || typeof adapter.sendText !== "function") {
        throw new Error("telegram outbound adapter has no sendText");
      }
      const res = await adapter.sendText({
        cfg: pluginConfigRef,
        to: String(chatId),
        text,
        threadId: threadId != null ? threadId : null,
      });
      const messageId = res?.messageId ?? null;
      console.log(`[send-fallback] relayed Case-A reply to ${chatId}/${threadId ?? "-"} (msg ${messageId ?? "?"})`);
      logLine({ event: "relayed", ...meta, transport: "in-process", messageId });
      // Settle the commitment ONLY here — after an ALLOWED delivery actually landed.
      if (meta?.ledgerId) {
        appendLedger({ event: "ledger_cleared", status: "cleared", ledgerId: meta.ledgerId,
          chatId, threadId: threadId ?? null, runId: meta.runId, messageId });
        logLine({ event: "ledger_cleared", ...meta, messageId });
      }
    } catch (err) {
      console.error("[send-fallback] deliver failed:", err?.message || err);
      logLine({ event: "relay_failed", ...meta, transport: "in-process", error: String(err?.message || err) });
      // Delivery failed => leave the ledger entry PENDING (uncleared) as a durable
      // record that a gate-accepted reply was lost in transport, for follow-up.
      if (meta?.ledgerId) logLine({ event: "ledger_unsettled", ...meta, error: String(err?.message || err) });
    }
  })();
}

function readEntries(path) {
  const out = [];
  let raw;
  try {
    raw = readFileSync(path, "utf-8");
  } catch {
    return out;
  }
  for (const line of raw.split("\n")) {
    const s = line.trim();
    if (!s) continue;
    try { out.push(JSON.parse(s)); } catch { /* skip partial/bad line */ }
  }
  return out;
}

// Find the last string-content user prompt's text (this turn's injected prompt).
function lastPromptText(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const o = entries[i];
    const m = o && (o.message || o);
    if (o && o.type === "user" && m && typeof m.content === "string") return m.content;
  }
  return "";
}

// Resolve THIS conversation's Claude CLI transcript. hookContext.sessionId is the
// gateway session id (not the CLI filename), so match by the injected prompt's
// chat_id (+ topic) across the agent's project dir, most-recently-modified first.
function resolveTranscript(workspaceDir, chatId, threadId) {
  const slug = projectSlug(workspaceDir);
  if (!slug) return null;
  const dir = join(HOME, ".claude", "projects", slug);
  if (!existsSync(dir)) return null;
  let files;
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => { try { return { f, m: statSync(join(dir, f)).mtimeMs }; } catch { return null; } })
      .filter(Boolean)
      .sort((a, b) => b.m - a.m)
      .slice(0, 12);
  } catch {
    return null;
  }
  const cid = String(chatId);
  const tid = threadId != null ? String(threadId) : "";
  for (const { f } of files) {
    const path = join(dir, f);
    const entries = readEntries(path);
    if (!entries.length) continue;
    const prompt = lastPromptText(entries);
    if (!prompt || !prompt.includes(cid)) continue;
    if (tid && !(prompt.includes(`"topic_id": "${tid}"`) || prompt.includes(`topic:${tid}`))) continue;
    return { path, file: f, entries };
  }
  return null;
}

export function register(api) {
  // Capture the in-process runtime + config for deliver()'s adapter send.
  pluginRuntime = api?.runtime ?? null;
  pluginConfigRef = api?.config ?? null;
  // Current OpenClaw supplies plugin configuration on the registration API;
  // lifecycle hook contexts deliberately omit it. Preserve legacy hook support
  // only when the registration API has no plugin configuration at all.
  const registeredPluginConfig = api?.pluginConfig
    ?? api?.config?.plugins?.entries?.["send-fallback"]?.config;

  // Record every outbound send for its run. Authoritative send-detection signal
  // on the CLI backend (after_tool_call does not fire there).
  api.on("message_sent", (event, ctx) => {
    try {
      const runId = event?.runId || ctx?.runId;
      logLine({ event: "diag_sent", evRunId: event?.runId, ctxRunId: ctx?.runId,
        to: event?.to, success: event?.success, evSessionKey: event?.sessionKey,
        ctxSessionKey: ctx?.sessionKey, evKeys: event ? Object.keys(event) : null });
      if (!runId) return;
      const run = getRun(runId);
      run.sends.push({
        to: event?.to,
        success: event?.success !== false,
        sessionKey: event?.sessionKey || ctx?.sessionKey,
      });
    } catch (e) {
      console.error("[send-fallback] message_sent error:", e?.message);
    }
  });

  // After the turn, relay the final text iff the agent never sent to source (Case A).
  api.on("agent_end", (event, ctx) => {
    let runId;
    try {
      runId = event?.runId || ctx?.runId;
      const cfg = readConfig(registeredPluginConfig ?? ctx?.pluginConfig ?? (event?.context && event.context.pluginConfig));
      if (!cfg.enabled) return;

      const provider = ctx?.messageProvider;
      const turnSessionKey = ctx?.sessionKey;
      const sk = parseSessionKey(turnSessionKey);
      let text = extractLastAssistantText(event?.messages);

      // Scope first — the transcript scan (file I/O) only runs for in-scope turns.
      if (!sk || !sk.chatId) return;
      if (provider && provider !== "telegram") return;
      if (sk.kind && sk.kind !== "group" && sk.kind !== "supergroup" && sk.kind !== "channel") return;
      if (!inScope(cfg.onlyTopics, sk.chatId, sk.threadId)) return;
      if (event?.success === false) return;
      if (!runId) {
        logLine({ event: "skip", reason: "missing-run-identity", chatId: sk.chatId, threadId: sk.threadId });
        return;
      }
      const endKey = `${turnSessionKey}:${runId}`;
      if (handledAgentEnds.has(endKey)) {
        logLine({ event: "skip", reason: "agent-end-already-handled", runId,
          chatId: sk.chatId, threadId: sk.threadId });
        return;
      }
      // Synchronous admission precedes transcript checks and the detached send.
      // Remember even a source-send skip, otherwise a replay would lose that
      // evidence when the per-run accounting below is cleared.
      handledAgentEnds.set(endKey, Date.now());

      // message_sent count (secondary; does NOT fire for MCP-tool sends on the
      // CLI backend, kept only as an extra safety signal toward "sent").
      const run = runId ? runs.get(runId) : undefined;
      const recordedSourceSends = run ? run.sends.filter((s) => sendMatchesSource(s, sk, turnSessionKey)).length : 0;

      // AUTHORITATIVE send-detection: scan the on-disk CLI transcript for this
      // turn's message(action=send) tool_use blocks (the gateway hooks miss them).
      let tx = null;
      let txSends = { sourceSends: 0, otherChannelActions: 0, turnStartIdx: -1 };
      if (ctx?.workspaceDir) {
        tx = resolveTranscript(ctx.workspaceDir, sk.chatId, sk.threadId);
        if (tx) txSends = countTurnSends(tx.entries, sk.chatId);
      }
      const txResolved = !!tx;
      const sourceSends = txSends.sourceSends + recordedSourceSends;
      const otherChannelActions = txSends.otherChannelActions;

      logLine({ event: "diag_agent_end", evRunId: event?.runId, ctxRunId: ctx?.runId,
        ctxSessionKey: turnSessionKey, parsed: sk, provider, trigger: ctx?.trigger,
        msgCount: Array.isArray(event?.messages) ? event.messages.length : null,
        recordedSends: run?.sends ?? [], recordedSourceSends,
        txResolved, txFile: tx?.file ?? null, txSends, sourceSends, otherChannelActions,
        textPreview: text.slice(0, 80), messagesShape: summarizeMessages(event?.messages) });

      // Conservative: if we could not resolve the transcript we cannot prove the
      // agent did NOT send, so skip rather than risk a double-post.
      if (!txResolved && recordedSourceSends === 0) {
        logLine({ event: "skip", reason: "transcript-unresolved (cannot confirm no-send)",
          runId, chatId: sk.chatId, threadId: sk.threadId, trigger: ctx?.trigger,
          sourceSends, otherChannelActions, textPreview: text.slice(0, 80), dryRun: cfg.dryRun });
        return;
      }

      const decision = shouldRelay({
        trigger: ctx?.trigger,
        sourceSends,
        otherChannelActions,
        text,
        sentinels: cfg.sentinels,
      });

      const base = {
        runId, chatId: sk.chatId, threadId: sk.threadId, trigger: ctx?.trigger,
        sourceSends, otherChannelActions, txResolved, success: event?.success,
        textPreview: text.slice(0, 80),
        decision: decision.relay, reason: decision.reason, dryRun: cfg.dryRun,
      };

      if (!decision.relay) { logLine({ event: "skip", ...base }); return; }

      // Fix B (Sami msg 2325): STRUCTURAL path scoping, enforce from day one.
      // The Case-A relay only ever carries end-of-turn / trailing narration: this
      // branch is reached ONLY when the agent made ZERO message(action=send) calls
      // to the source this turn (sourceSends>0 short-circuits in shouldRelay). A
      // genuine reply always goes out through the message() tool; a turn with no
      // such send is a HOLD by design, and its trailing text is Alfred's private
      // reasoning, not an outgoing answer (the 2026-07-18 Dev Contract leak:
      // "Holding. That's Sami and DRO discussing my memory architecture..."). So a
      // hold = structurally zero bytes, enforced HERE — not left to the narration/
      // recap/status/content matchers downstream, which are recall-limited and let
      // that exact line through. This is not a judgment call, it is a path scope.
      // Escape hatch: allowNarrationRelay:true restores the legacy prose-relay for
      // debugging only; it is NOT set in prod config, so default behavior = hold.
      // Commitment ledger (Sami msg 2332). Fix B made a hold structurally zero bytes,
      // but that also dropped genuine replies Alfred wrote as end-of-turn prose and
      // forgot to send via message() (2 in 70 min, 2026-07-18). The ledger is the
      // compensating control: run the SAME gated send path this no-send turn would
      // use, with enforceHoldNarration:true. If it BLOCKS (no open window / hold-
      // narration / rate cap) the turn stays a hold — zero bytes, no ledger entry
      // (leak-safe). If it ALLOWS, the text is a forgotten genuine reply inside an
      // open window: record the commitment, then fall through to the same content-
      // gate + deliver path so all gates re-run on the resend; deliver() clears the
      // entry on ALLOWED delivery.
      //
      // Leak-safety: enforceHoldNarration:true hard-blocks hold/observer narration on
      // the resend even while the GLOBAL hold-narration flag stays shadow, so the
      // ledger can never become a new leak channel (the 2026-07-18 leak had an open
      // window; here it lands in the BLOCK branch and is dropped, not resent).
      let ledgerId = null;
      if (cfg.allowNarrationRelay !== true) {
        const holdGate = rulesGate(spamDecide, rulesLoadFailed, {
          channel: "telegram", conv: sk.chatId, threadId: sk.threadId,
          content: text, sessionKey: turnSessionKey, enforceHoldNarration: true,
        });
        // Blocked (incl. fail-closed relay:false/dryRun:false) => genuine hold: drop.
        if (!holdGate.relay && !holdGate.dryRun) {
          spamLog({ event: "suppressed", via: "send-fallback",
            reason: "narration_scoped_no_source_send", chatId: sk.chatId,
            threadId: sk.threadId ?? null, preview: text.slice(0, 140), dryRun: false });
          logLine({ event: "relay_blocked", ...base, reason: holdGate.reason || "narration_scoped_no_source_send" });
          return;
        }
        // Open window + gate-clean => forgotten genuine reply. Record the commitment;
        // deliver() settles it with a ledger_cleared row on ALLOWED delivery.
        ledgerId = appendLedger({
          event: "ledger_entry", status: "pending", chatId: sk.chatId,
          threadId: sk.threadId ?? null, runId, reason: holdGate.reason,
          preview: text.slice(0, 140), len: text.length,
        });
        logLine({ event: "ledger_entry", ...base, ledgerId, reason: holdGate.reason });
      }

      // Rule (b): output-guard narration / no-recap. On a Case-A no-send turn a
      // final text that reads as an action-recap ("removed the cron successfully",
      // "I've updated the config", "already handled") must NOT be relayed — the ack
      // is a reaction, not a chat post. Shadow-first: recapShadowMode !== false logs
      // recap_detect and STILL relays; flip to false to suppress (recap_suppress).
      const recapShadow = cfg.recapShadowMode !== false;
      if (looksLikeRecap(text)) {
        logLine({ event: recapShadow ? "recap_detect" : "recap_suppress", ...base, shadow: recapShadow });
        if (!recapShadow) return;
      }

      // Status-note guard (msg 1947 leak class): present-tense state assertions and
      // turn-summary headers. Separate flag so it starts SHADOW (log statusnote_detect,
      // still relay) even though recapShadowMode is already enforcing; flip
      // statusNoteShadowMode:false to suppress once detects show zero false-positives.
      const statusNoteShadow = cfg.statusNoteShadowMode !== false;
      if (looksLikeStatusNote(text)) {
        logLine({ event: statusNoteShadow ? "statusnote_detect" : "statusnote_suppress", ...base, shadow: statusNoteShadow });
        if (!statusNoteShadow) return;
      }

      if (cfg.dryRun) {
        console.log(`[send-fallback] DRY-RUN would relay to ${sk.chatId}/${sk.threadId ?? "-"}: ${text.slice(0, 80)}`);
        logLine({ event: "dryrun_would_relay", ...base });
        return;
      }

      // Same pre-delivery correction as host message and automatic reply paths.
      // Keep existing once-per-run admission and never initiate an extra send.
      const correction = normalizeDeliveryInference(text);
      if (correction.changed) {
        text = correction.text;
        logLine({ event: "delivery_inference_corrected", ...base, reasons: correction.reasons });
      }

      // Outbound-spam-guard: gate the plain-text relay through the SAME engine
      // as the before_tool_call MCP-send gate. dryRun logs only; enforcement
      // (skip the relay) is gated on !dryRun so this cannot silence Alfred yet.
      const gate = rulesGate(spamDecide, rulesLoadFailed, { channel: "telegram", conv: sk.chatId, threadId: sk.threadId, content: text, sessionKey: turnSessionKey, enforceHoldNarration: true });
      spamLog({ event: gate.relay ? "allow" : "suppressed", via: "send-fallback",
        reason: gate.reason, chatId: sk.chatId, threadId: sk.threadId ?? null,
        preview: text.slice(0, 140), dryRun: gate.dryRun });
      // F1 fail-closed: engine unavailable => relay:false, dryRun:false => held here.
      // Normal shadow (allow:false, dryRun:true) still relays; enforced block holds.
      if (!gate.relay && !gate.dryRun) {
        logLine({ event: "relay_blocked", ...base, reason: gate.reason });
        return;
      }

      // Content-check gate: same shared matchers as the before_tool_call MCP gate,
      // closing the side door where plain end-of-turn replies skipped content checks.
      // Shadow-first (relayContentShadowMode default true): logs *_relay_detect and
      // STILL relays; suppresses only when master + per-rule flags are both enforcing.
      // FAIL-OPEN: any error or missing engine falls through to the relay.
      try {
        const gc = (typeof guardCfg === "function") ? guardCfg() : null;
        if (gc && guardMatchers) {
          const relayShadow = cfg.relayContentShadowMode !== false; // default: shadow ON
          const cg = contentGate(guardMatchers, gc, relayShadow, { content: text, conv: sk.chatId, threadId: sk.threadId });
          if (cg.over != null) {
            logLine({ event: "relay_charcap_over", ...base, len: cg.over, cap: Number(gc.charCap) > 0 ? Number(gc.charCap) : 100 });
          }
          if (cg.rule === "preamble_strip") {
            // Strip branch (Sami 2189): log the exact would-strip text vs kept body.
            // Enforce rewrites text to the body; shadow logs and relays original.
            const ev = cg.exempt ? "preamble_strip_relay_exempt"
              : cg.strippedContent != null ? "preamble_strip_relay_strip"
              : "preamble_strip_relay_detect";
            logLine({ event: ev, ...base, wouldStrip: cg.strip, keptBody: cg.keptBody,
              keptBodyLen: (cg.keptBody || "").length, shadow: cg.shadow, ruleShadow: cg.ruleShadow });
            if (cg.strippedContent != null) text = cg.strippedContent; // drop preamble, keep answer
          } else if (cg.rule) {
            const ev = cg.exempt ? cg.rule + "_relay_exempt"
              : cg.suppress ? cg.rule + "_relay_suppress"
              : cg.pathExempt ? cg.rule + "_relay_pathexempt"
              : cg.rule + "_relay_detect";
            logLine({ event: ev, ...base, match: cg.hit, shadow: cg.shadow, ruleShadow: cg.ruleShadow });
            if (cg.suppress) return; // enforced content block → hold the relay
          }
        }
      } catch (e) {
        logLine({ event: "error", via: "content-gate", error: String(e?.message || e) });
        // FAIL-OPEN: fall through and relay
      }

      // Fire-and-forget: returns immediately so the gateway event loop frees up
      // to service the relay's WS send. Outcome is logged from deliver's callback.
      deliver(sk.chatId, sk.threadId, text, { ...base, ledgerId });
    } catch (e) {
      console.error("[send-fallback] agent_end error:", e?.message);
    } finally {
      if (runId) runs.delete(runId);
      pruneRuns();
    }
  });

  console.log("[send-fallback] registered ✓ (Case-A zero-send fallback delivery)");
}

export default { register };
