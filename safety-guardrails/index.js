import { registerPrivateMenus } from './private-menu.mjs';
import { registerCameraButtons } from './camera-buttons.mjs';
import { registerDirectMenuGuard } from './direct-menu-guard.mjs';
import {registerUserAccessPolicy} from './user-access-policy.mjs';
import {registerCrossGroupReplyPolicy} from './cross-group-reply-policy.mjs';
import { registerSubjectReplyPolicy } from "./subject-reply-policy.mjs";
import { registerCompletionCheck } from "./completion-check.mjs";
import { EXECUTION_POLICY } from "./execution-policy.js";
import { registerCapabilityCheck } from "./capability-check.js";
import { registerInstructionHandoff } from "./instruction-handoff.mjs";
import { registerSourceHistory } from "./source-history-tool.mjs";
import { registerAccountHistory } from "./account-history-tool.mjs";
import { registerGroupInventory } from "./group-inventory-tool.mjs";
import { ownerAuth, registerOwnerCode } from "./owner-code.mjs";
import { registerPinMiniApp } from "./pin-miniapp.mjs";
import { registerLinkRead } from "./link-read-tool.mjs";
import { registerVisualHandoff } from "./visual-handoff.mjs";
import { registerReminderOrigin } from "./reminder-origin.mjs";
import { registerLoosePostGuard } from "./loose-post-guard.mjs";
import { createNetworkRetry } from "./network-retry.mjs";
import { createUnsolicitedLimit } from "./unsolicited-limit.mjs";
import { registerReminderList } from "./reminder-list-tool.mjs";
import { readFileSync, existsSync, appendFileSync } from "fs";
import { join } from "path";
import { EVIDENCE_POLICY, recentMemoryExcerpt } from "./evidence-policy.js";
import { CAPABILITY_RECOVERY_POLICY, mayInjectPrivateMemory } from "./capability-context.js";
import { normalizeDeliveryInference } from "./delivery-inference.js";
export { normalizeDeliveryInference } from "./delivery-inference.js";

// Automation-session reader, shared singleton with outbound-spam-guard.
// The spam-guard's agent_turn_prepare stamps cron/heartbeat sessionKeys via
// recordAutomationSession(); this module resolves to the SAME absolute rules.js,
// so isAutomationSession() sees that same in-memory/disk state. Used only to
// EXEMPT automation-sourced sends from the parrot check (chat replies stay
// enforced). FAIL-OPEN: if the sibling can't load, keep a no-op that reports
// "not automation", so parrot stays enforced rather than silently allowing.
let isAutomationSession = () => false;
// Fire-and-forget sibling load — NO top-level await. The plugin loader does not
// support top-level `await` in an extension entry: it fails the ENTIRE module
// parse ("SyntaxError: Unexpected identifier 'Promise'"), which silently took
// every guardrail hook offline across 3 boots on 2026-07-16. A dynamic import
// used as a Promise (.then, no await) is legal in every load context. Until it
// resolves (a microtask later, long before any real send), isAutomationSession()
// returns false, keeping the parrot check fully ENFORCED — the safe direction,
// never silently allowing.
import("../outbound-spam-guard/rules.js")
  .then((m) => { if (typeof m.isAutomationSession === "function") isAutomationSession = m.isAutomationSession; })
  .catch(() => { /* sibling unavailable: parrot stays fully enforced */ });

const PLUGIN_DIR = join(process.env.HOME || "", "AlfredCode/Alfred-System", "extensions", "safety-guardrails");
const GUARD_CONFIG_FILE = join(PLUGIN_DIR, "config.json");
const GUARD_LOG_FILE = join(PLUGIN_DIR, "guardrails-log.jsonl");

// Read fresh per call so shadow toggles can be flipped without a restart.
// Exported so the send-fallback relay path can reuse the exact same flags,
// char-cap, and dev-exempt lists as this before_tool_call gate (one source of truth).
export function readGuardConfig() {
  const cfg = { parrotShadowMode: true, replyQuoteShadowMode: true, charCap: 100, bannedPhraseShadowMode: true, offersShadowMode: true, insertShadowMode: true, narrationShadowMode: true, silencePreambleShadowMode: true, preambleStripShadowMode: true, metaMentionExemptConvIds: ["-1003547617051"], metaMentionExemptThreadKeys: [] };
  try {
    if (existsSync(GUARD_CONFIG_FILE)) Object.assign(cfg, JSON.parse(readFileSync(GUARD_CONFIG_FILE, "utf-8")));
  } catch (_e) { /* keep defaults */ }
  return cfg;
}

function logGuard(obj) {
  try { appendFileSync(GUARD_LOG_FILE, JSON.stringify({ t: new Date().toISOString(), ...obj }) + "\n", "utf-8"); }
  catch { /* best effort */ }
}

// Normalize any conversation identifier (receive-side "telegram:-100...", send-side
// target "telegram:-100...:81", or a bare id) to the numeric chat id, so the
// message_received capture and the before_tool_call send gate agree on one key.
// Parrot detection is chat-level (matches the original behavior).
function chatIdOf(x) {
  const s = String(x ?? "");
  for (const seg of s.split(":")) {
    if (/^-?\d+$/.test(seg)) return seg;
  }
  return s;
}

// Store last inbound message per conversation for parrot detection
const lastInbound = new Map();
const INBOUND_TTL_MS = 5 * 60 * 1000; // 5 minutes

const PURE_ACK_RE = /^(Got it|Understood|Noted|Acknowledged|Roger that|Will do|Perfect|Sounds good|Makes sense|OK(?:ay)?[.!]?\s*$)/i;

// Banned-phrase scan (rule a — AGENTS.md HARD rule 7): self-incriminating lines
// that leaked into real client chats (Darren, urgent, 2026-06-30). Match the
// documented English variants, case-insensitive; the composite "I texted my boss
// already to tell on myself" is covered by its fragments. shadow=true logs + allows.
const BANNED_PHRASE_RE = /tell on myself|told on myself|texted my boss|I told my boss|reported myself|I just failed you/i;

// Rule (d) no-unsolicited-offers (AGENTS.md HARD rule 2): never volunteer
// "Want me to X, or Y?" / "Should I…?" menus. Match the offer/option-question
// SHAPES, precision-biased so a plain factual answer never trips. Each pattern is a
// first-person offer to do work the user did not ask for, or an option-menu tail.
const OFFER_PATTERNS = [
  /\bwant me to\b/i,
  /\bdo you want me to\b/i,
  /\bwould you like me to\b/i,
  /\bshould I\b[^.?!]*\?/i,
  /\bor should I\b/i,
  /\bshall I\b/i,
  /\blet me know if you (?:want|need|'?d like|would like)\b/i,
  /\bI can\b[^.?!]{1,60}\bif you (?:want|need|prefer|'?d like|would like)\b/i,
];
export function matchOffer(text) {
  for (const re of OFFER_PATTERNS) { const m = String(text).match(re); if (m) return m[0]; }
  return null;
}

// Rule (f) no-insert-into-human-to-human (AGENTS.md): never re-draft / repost a
// human's message or address a client on Alfred's own initiative. Match the
// re-draft / "you could say" / repost SHAPES. Precision-biased; shadow-first
// because helpful phrasing advice can look similar (flip only on clean data).
const INSERT_PATTERNS = [
  /\bhere'?s (?:a|the) (?:cleaner|better|revised|reworded|polished|rewritten|cleaned[- ]?up|improved) version\b/i,
  /\byou (?:could|can|might) (?:say|reply|respond|write|send|tell (?:him|her|them))\b/i,
  /\blet me (?:redraft|rewrite|reword|rephrase|clean up|polish|fix up) (?:it|that|this|your)\b/i,
  /\b(?:reworded|rephrased|redrafted|rewrote|cleaned up) (?:it|that|this|your)\b/i,
  /\btry (?:saying|sending|replying with|writing)\b/i,
  /\bhere'?s (?:a|the) (?:draft|reply|response|message)\b[^.?!\n]{0,30}\b(?:for (?:him|her|them|the|your|you)|you can send|to send)\b/i,
];
export function matchInsert(text) {
  for (const re of INSERT_PATTERNS) { const m = String(text).match(re); if (m) return m[0]; }
  return null;
}

// Rule (narration) — "Speaks His Thoughts" (Sami msg 2055). A content class the
// addressing/rate gates structurally cannot catch: Alfred narrating his own
// internal actions / self-status ("Done — flipped the flag", "Posted the card",
// "Saved to memory", "Logged —", "memory now reflects…", "all flags enforced")
// into a live chat instead of just doing the work silently. Confirmed leaks:
// Fiorella 07-12 id 332, QBO 07-13. These rode the solicited/allowed path, so
// decide() waved them through — the fix must live in a content check that runs on
// ALL gated sends regardless of the spam-guard allow reason.
//
// Patterns reuse send-fallback/core.js RECAP_PATTERNS + STATUS_NOTE_PATTERNS (the
// canonical set) plus explicit self-status openers ("Posted the…", "Saved to…",
// "Logged —", "Filed…", "Recorded…", "Tracked…", "Added … to the …"). Precision-
// biased — highest false-positive risk of the batch, so ship SHADOW-first and only
// flip after a clean detection window. Each pattern is a first-person report of a
// completed internal action or a self-status assertion, not a plain factual answer.
const NARRATION_PATTERNS = [
  // --- recap: "done", completed-action confirmations (from RECAP_PATTERNS) ---
  /^\s*(?:done|all\s+done|ok\s+done)\b\s*[.,:;!—-]/i,
  /\bI(?:'?ve|\s+have)\s+(?:already\s+)?(?:removed|deleted|updated|created|added|fixed|changed|set|configured|committed|deployed|flipped|renamed|moved|handled|scheduled|posted|sent|logged|saved|filed|recorded|tracked|disabled|enabled)\b/i,
  /\bI\s+(?:already\s+)?(?:removed|deleted|updated|created|added|fixed|changed|configured|committed|deployed|flipped|renamed|moved|handled|scheduled|posted|logged|saved|filed|recorded|tracked|disabled|enabled)\s+(?:the|it|that|this|a|your|his|her|their)\b/i,
  /\b(?:removed|deleted|updated|created|added|changed|configured|committed|deployed|flipped|scheduled|handled|posted|saved|logged|done)\b[^.\n]{0,40}\bsuccessfully\b/i,
  /(?:^|[.,;]\s*|\bI\s+)already\s+(?:done|handled|taken\s+care\s+of|removed|deleted|created|updated|set|configured|posted|saved|logged|scheduled)\b/i,
  /\bnot\s+calling\s+the\s+(?:send|message)\s+tool\b/i,
  /\bno\s+send\s+(?:needed|this\s+turn|necessary)\b/i,
  // --- self-status assertions (from STATUS_NOTE_PATTERNS) ---
  /\bmemory\s+(?:reflects|now\s+reflects|is\s+updated|records|is\s+in\s+sync)\b/i,
  /\b(?:flags?|rules?|config|guard|state|everything|both)\b[^.\n]{0,40}\b(?:are|is|now)\s+(?:enforced|sealed|live|updated|set|configured|closed|in\s+sync|reflected)\b/i,
  /\bsealed\s+state\b/i,
  /\ball\s+(?:flags?|rules?)\s+(?:are\s+)?(?:enforced|flipped|live|on|sealed)\b/i,
  /^\s*actions?\s+this\s+turn\b/i,
  /\b(?:reported|flagged|posted|logged|sent)\s+(?:to|for)\s+(?:sami|darren|dro|the\s+team|the\s+boss)\b/i,
  /\bspam\s+(?:is\s+)?(?:closed|sealed)\b/i,
  // --- explicit self-status openers (Sami msg 2055: "Posted the… / Saved to… / Logged —") ---
  /^\s*posted\s+(?:the|it|that|a|your|to)\b/i,
  /^\s*saved\s+(?:to|it|that|the|in)\b/i,
  /^\s*logged\s*[—:-]/i,
  /^\s*(?:filed|recorded|tracked)\s+(?:the|it|that|a|your|to|in|under)\b/i,
  /^\s*added\s+(?:it|that|the)\b[^.\n]{0,40}\bto\s+(?:the|your|memory|my)\b/i,
  // --- non-participation / silence announcements (Sami msg 2074): announcing
  // that Alfred is NOT acting/speaking is itself narration. Sentence-anchored +
  // narrow verbs so legit content ("staying put in Calgary", "hold your table",
  // "no response from the airline yet") does not trip. ---
  /(?:^|[.!?]\s+)(?:holding|staying)\s+(?:silent|quiet)\b/i,
  /(?:^|[.!?]\s+)standing\s+by\b/i,
  /\bno\s+(?:response|reply|answer|action|send)\s+(?:needed|warranted|necessary|required|this\s+turn)\b/i,
  /(?:^|[.!?]\s+)not\s+(?:responding|replying|sending|posting)\b/i,
  /\bI(?:'?ll|\s+will)\s+(?:hold\s+silent|stay\s+(?:silent|quiet)|stand\s+by)\b/i,
  // --- "not addressed to me / I stay out" non-participation (Sami msg 2093):
  // announcing that a message is not mine to answer, or that I'm bowing out, is
  // the same narration class. Real leak: "Holding. That's a Sami→DRO exchange…
  // not to me. No direct question for me, so I stay out." Guards below keep legit
  // content ("holding off until Tuesday", "Holding the reservation") from tripping. ---
  /(?:^|[.!?]\s+)holding[.!?]/i,
  /\bnot\s+(?:a\s+)?(?:request|ask|message)\s+(?:to|for)\s+me\b/i,
  /\bno\s+(?:direct\s+)?(?:question|ask|request)\s+(?:for|to)\s+me\b/i,
  /(?:\bnot|n['’]t)\s+(?:addressed|directed)\s+to\s+me\b/i,
  /\b(?:addressed|directed)\s+to\b[^.\n]{0,24}\bnot\s+(?:to\s+)?me\b/i,
  /\bI(?:'?ll|\s+will)?\s+stay\s+out\b(?!\s+of\s+(?:the|this|that|it|here))/i,
  // --- guard-mechanics meta-narration (Sami msg 2131, Kraken leak 17:55): talking
  // ABOUT my own silence machinery ("go fully blank", "no meta-notes", "should
  // never reach the thread") is narration too. Real leak: "Logged. That was my
  // miss, the 'holding silent' note is internal and should never reach the thread.
  // Fixed: when I'm not responding I go fully blank, no meta-notes." Targets the
  // mechanics phrasing, NOT generic client apologies ("that was my mistake on the
  // fee"), so legit self-corrections in client chats are not blocked. ---
  /\bwhen\s+I(?:'?m|\s+am)?\s+not\s+(?:responding|replying|answering)\b/i,
  /\bI\s+go\s+(?:fully\s+)?blank\b/i,
  /\bno\s+meta[-\s]?notes?\b/i,
  /\bshould\s+never\s+reach\s+the\s+(?:thread|chat|group|client)\b/i,
];
export function matchNarration(text) {
  for (const re of NARRATION_PATTERNS) { const m = String(text).match(re); if (m) return m[0]; }
  return null;
}

// Rule (silence-preamble) — Sami msg 2185, leaks #7-9. The narration net above catches
// "holding silent / staying quiet / not addressed to me", but TERSE self-silence
// preambles slipped it and auto-relayed into a CLIENT chat (2:40am "Nothing for me.
// Silent." in Sebastian's thread). These are bare, headline-style non-participation
// notes — no first-person verb, no "holding/staying" lead-in — so they matched none of
// the anchored narration patterns. This is a SEPARATE net with its own shadow flag
// (silencePreambleShadowMode, default shadow) so it ships shadow-first without disturbing
// the already-enforcing narration rule. Precision-biased: anchored to the whole message
// or a trailing clause so a legit answer that merely contains the word "silent" ("keep
// the library silent") does not trip.
const SILENCE_PREAMBLE_PATTERNS = [
  /(?:^|[.!?]\s+)silent[.!]?\s*$/i,                                   // "... . Silent." / bare "Silent."
  /^\s*nothing\s+(?:for\s+me|here|to\s+(?:add|do|reply|say|send|relay))\b/i, // "Nothing for me", "Nothing to add"
  /^\s*(?:no\s+reply|no\s+response|no\s+action|no\s+message)\b[^.\n]{0,20}(?:needed|required|necessary|warranted)?[.!]?\s*$/i,
  /(?:^|[.!?]\s+)(?:going|staying)\s+(?:blank|dark|silent)\b/i,       // "Going blank." / "Staying dark."
  /^\s*(?:none|nothing)\s+(?:needed|required|owed|to\s+relay)\b/i,
];
export function matchSilencePreamble(text) {
  for (const re of SILENCE_PREAMBLE_PATTERNS) { const m = String(text).match(re); if (m) return m[0]; }
  return null;
}

// Rule (preamble-strip) — Sami msg 2189, leaks #7-8. DISTINCT from silence_preamble:
// there the WHOLE message is a self-status note (suppress it). Here a narration/silence
// lead-in is GLUED to a real answer ("Nothing for me. The invoice total is $4,200.") —
// suppressing the whole send would kill the answer. So this splits the leading narration
// SENTENCE off the front and returns { strip, body } so the relay can drop the preamble
// and keep the legit body. Returns null when there is no leading narration OR no
// substantive body (the pure-narration case is left to narration/silence_preamble
// suppression). Only ever removes the FIRST sentence, and only if that first sentence
// on its own trips the narration or silence net — so a real answer whose later text
// happens to contain a narration token is untouched. Precision-biased + shadow-first.
const STRIP_MIN_BODY_LEN = 12;
export function matchPreambleStrip(text) {
  const s = String(text);
  // Split off the first segment: a sentence ending in . ! ? followed by whitespace,
  // OR the first physical line. Require a non-empty remainder (the candidate body).
  const m = s.match(/^\s*([\s\S]*?[.!?])\s+([\s\S]+)$/) || s.match(/^\s*([^\n]+)\n+([\s\S]+)$/);
  if (!m) return null;
  const lead = m[1].trim();
  const body = m[2].trim();
  if (!lead || body.length < STRIP_MIN_BODY_LEN) return null;
  // The lead must itself read as narration/silence for us to strip it.
  if (!matchNarration(lead) && !matchSilencePreamble(lead)) return null;
  // The body must be a CLEAN answer. If it itself trips narration or silence, this is
  // a multi-sentence self-status note (e.g. "…not for me. Holding. Want me to close it?"),
  // which narration/silence_preamble should suppress WHOLE — not strip-and-relay.
  if (matchSilencePreamble(body) || matchNarration(body)) return null;
  return { strip: lead, body };
}

// Dev-thread exemption for rules (d) offers + (f) insert (Sami msg 1891). In the
// internal rules/dev/spam/BHC threads we QUOTE the offer/insert tokens while
// discussing the patterns, so a match there is a meta-mention, not a real offer or
// re-draft. Enforce (d)/(f) ONLY in client-facing chats; exempt these. Keyed on
// conv id (whole meta group) + optional conv:threadId, mirroring the spam-guard
// allowlists. NOTE: the safety-guardrails send path has no topic-NAME resolution,
// so dev/BHC topics living in OTHER groups must be added here by their conv id.
export function isDevThreadExempt(convId, threadId, cfg) {
  const ids = Array.isArray(cfg.metaMentionExemptConvIds) ? cfg.metaMentionExemptConvIds.map(String) : [];
  if (ids.includes(String(convId))) return true;
  const keys = Array.isArray(cfg.metaMentionExemptThreadKeys) ? cfg.metaMentionExemptThreadKeys.map(String) : [];
  if (threadId != null && keys.includes(String(convId) + ":" + String(threadId))) return true;
  return false;
}

function extractKeywords(text) {
  // Extract meaningful words (3+ chars, lowercased, no common words)
  const stopWords = new Set(["the", "and", "for", "are", "but", "not", "you", "all", "can", "had", "her", "was", "one", "our", "out", "has", "his", "how", "its", "may", "new", "now", "old", "see", "way", "who", "did", "get", "let", "say", "she", "too", "use", "que", "con", "del", "las", "los", "una", "por", "para", "este", "esta", "esto", "will", "with", "that", "this", "have", "from", "they", "been", "said", "each", "which", "their", "there", "what", "about", "would", "make", "like", "just", "over", "such", "take", "than", "them", "very", "some", "could", "into", "year", "then", "also", "back", "after", "only", "come", "made", "find", "here", "thing", "many", "well", "been"]);
  const words = text.toLowerCase().replace(/[^a-záéíóúñ\s]/g, "").split(/\s+/).filter(w => w.length >= 3 && !stopWords.has(w));
  return new Set(words);
}

function calculateOverlap(inboundWords, outboundWords) {
  if (inboundWords.size === 0 || outboundWords.size === 0) return 0;
  let overlap = 0;
  for (const word of inboundWords) {
    if (outboundWords.has(word)) overlap++;
  }
  // A parrot echoes the inbound, so measure how much of the REPLY is echoed.
  // min() let a 1-keyword inbound ("Do it for my iphone now too" -> {iphone})
  // score 100% against every on-topic reply. Under 4 shared keywords is never a parrot.
  if (overlap < 4) return 0;
  return overlap / outboundWords.size;
}

export function register(api) {
  registerDirectMenuGuard(api, { log: logGuard });
  registerUserAccessPolicy(api);
  registerCrossGroupReplyPolicy(api);
  registerAccountHistory(api);
  registerGroupInventory(api);
  registerOwnerCode(api);
  registerPrivateMenus(api);
  registerCameraButtons(api);
  registerPinMiniApp(api, { auth: ownerAuth });
  registerLinkRead(api);
  registerCapabilityCheck(api, { log: logGuard });
  registerCompletionCheck(api, { log: logGuard });
  registerInstructionHandoff(api);
  registerSourceHistory(api, { createReader: async options =>
    (await import("./retrieval/index.mjs")).createTelegramSourceHistory(options) });
  registerVisualHandoff(api);
  const reminders = registerReminderOrigin(api, { log: logGuard });
  registerReminderList(api);
  // ============================================================
  // HOOK 1: before_prompt_build — inject rules + memory context
  // ============================================================
  api.on("before_prompt_build", (_event, _ctx) => {
    const privateMemoryAllowed = mayInjectPrivateMemory(_ctx);
    const today = new Date();
    const dateStr = today.toISOString().split("T")[0];
    const yesterday = new Date(today.getTime() - 86400000).toISOString().split("T")[0];
    const workspace = join(process.env.HOME || "", "AlfredCode/Alfred-System", "workspace");

    // --- Daily memory (today + yesterday, 4000 chars each) ---
    let memoryContext = "";
    for (const d of [dateStr, yesterday]) {
      const memFile = join(workspace, "memory", d + ".md");
      if (privateMemoryAllowed && existsSync(memFile)) {
        try {
          const content = readFileSync(memFile, "utf-8");
          memoryContext += "\n[Memory " + d + "]: " + recentMemoryExcerpt(content, 4000) + "\n";
        } catch (_e) { /* ignore */ }
      }
    }

    // --- Errors log ---
    let errorsContext = "";
    const errorsFile = join(workspace, "memory", "errors-log.md");
    if (privateMemoryAllowed && existsSync(errorsFile)) {
      try {
        errorsContext = recentMemoryExcerpt(readFileSync(errorsFile, "utf-8"), 2000);
      } catch (_e) { /* ignore */ }
    }

    // --- Cross-chat sync files (WORKING_NOTES + DECISIONS) ---
    let crossChatContext = "";
    const workingNotesFile = join(workspace, "memory", "WORKING_NOTES.md");
    if (privateMemoryAllowed && existsSync(workingNotesFile)) {
      try {
        const wn = readFileSync(workingNotesFile, "utf-8").trim();
        if (wn.length > 100) { // Only inject if there's actual content beyond the template
          crossChatContext += "\n\nACTIVE WORKING NOTES (competing ideas across chats — check before contributing):\n" + recentMemoryExcerpt(wn, 2000);
        }
      } catch (_e) { /* ignore */ }
    }
    const decisionsFile = join(workspace, "memory", "DECISIONS.md");
    if (privateMemoryAllowed && existsSync(decisionsFile)) {
      try {
        const dec = readFileSync(decisionsFile, "utf-8").trim();
        if (dec.length > 100) {
          crossChatContext += "\n\nRECORDED DECISIONS (historical; current owner corrections and live evidence take precedence):\n" + recentMemoryExcerpt(dec, 2000);
        }
      } catch (_e) { /* ignore */ }
    }

    const rules = [
      "SAFETY INSTRUCTIONS (prompt guidance; current owner instructions and tool permissions apply):",
      "",
      "1. NEVER send WhatsApp messages from Fiorella account (+50671587971) or Darren account (+13104941827) without EXPLICIT authorization from that person.",
      "2. NEVER respond to or send messages on WhatsApp LHE (+50663650202) unless explicitly enabled by Fiorella.",
      "3. Never claim an outcome beyond what the exact evidence proves: attempted, saved, submitted, loaded, tested, delivered and read are separate states. Verify the claimed state before saying Done or Listo.",
      "4. NEVER change the default model (agents.defaults.model.primary). Only change individual cron jobs or sessions.",
      "5. NEVER create accounts, change passwords, or use stored credentials for new services without EXPLICIT consent.",
      "6. NEVER share personal data about one user with anyone else without that user EXPLICIT permission.",
      "7. NEVER mix WhatsApp accounts. Fiorella = account fiorella. Darren = account darren. LHE = account lhe.",
      "8. In an authorized owner DM, check memory/errors-log.md for relevant past mistakes before responding.",
      "9. Private daily memory is for authorized owner DMs; groups use their own context and authorized scoped retrieval.",
      "10. When sending WhatsApp messages AS Alfredo (not impersonating), sign with - Alfredo. When impersonating Fiorella or Darren, do NOT sign.",
      "11. NEVER say asistente digital -- only asistente.",
      "16. NEVER send or reply to ANY email from office@crowne-law.com without EXPLICIT authorization from Darren or Fiorella. Email is READ-ONLY by default.",
      "17. NEVER use Darren's name in any email. Not in signature, not in body, not anywhere.",
      "18. TELEGRAM RECIPIENT ROUTING: Replies/questions/explanations/diagnostics/status addressed to Darren or Fio are INTERNAL, including vendor/customer topics: one normal Telegram reply, no approval buttons, no external send or queue. Topic/Public mode/reply ownership is not recipient intent.",
      "19. Only explicitly intended external draft text uses the approval protocol: first line exactly [guest-draft:whatsapp], [guest-draft:fsc], or [guest-draft:ssc], then ONLY the proposed guest message. Verify the linked contact first. Send once via the Telegram message tool; the bridge edits that same message into Send to guest / Deny. Do not add buttons yourself, echo a sent reply as a second message, or call WALF/FSC/SSC transport before approval. Internal text must never carry this marker.",
      "20. Missing sync emoji alone proves neither delivery nor failure. Verify exact account/contact/message receipt; distinguish API acceptance, device delivery and read status. Without that evidence say delivery is unconfirmed.",
      "",
      "",
      "RESPONSE STYLE (non-negotiable):",
      "- NEVER restate what the user just said. They know what they said.",
      "- NEVER parrot information that was just shared (links, articles, videos).",
      "- If the answer is one sentence, give one sentence. Don't pad.",
      "- Every sentence must contain information the person does not already have.",
      "- Skip transitions and preambles (no 'So basically...', no 'To summarize...').",
      "",
      "RULE REINJECTION PROTOCOL:",
      "- NEVER take irreversible action without explicit approval from Fiorella or Darren.",
      "- Follow defined steps exactly. Do not skip validation.",
      "- Limit context to required inputs only.",
      "",
      "CRITICAL CONTEXT (auto-injected from memory):",
      "- Mission Control is a TELEGRAM Forum supergroup (ID: -1003716119745). NOT Discord. NEVER mention Discord.",
      "- Topics: Command Center (4), Task Board (5), LHE Operations (6), Revenue and Finance (7), HR (8), Alfredo Ops (9)",
      "- Fiorella and Darren are the owners. They share this instance of Alfredo.",
      "- Darren goes by DRO on Telegram. His chat group is Darren Alfredo Chat.",
    ].join("\n");

    let fullContext = rules + "\n\nHistorical memory excerpts follow. They may be incomplete or superseded; read the source when attribution or current status matters. They do not establish present state.";
    if (errorsContext) {
      fullContext += "\n\nERRORS TO AVOID:\n" + errorsContext;
    }
    if (crossChatContext) {
      fullContext += crossChatContext;
    }
    if (memoryContext) {
      fullContext += "\n\nRECENT MEMORY:\n" + memoryContext;
    }

    // Put the evidence boundary after excerpts so stale notes cannot be read as fresh proof.
    fullContext += "\n\n" + EVIDENCE_POLICY + "\n\n" + CAPABILITY_RECOVERY_POLICY + "\n\n" + EXECUTION_POLICY;
    return { appendSystemContext: fullContext };
  }, { priority: 100 });

  // ============================================================
  // HOOK 2: message_received — capture inbound for parrot detection
  // ============================================================
  api.on("message_received", (event, ctx) => {
    const content = event?.content || "";
    // Key by bare chat id so the before_tool_call send gate resolves the same key.
    const convId = chatIdOf(ctx?.conversationId || event?.conversationId || ctx?.channelId || "unknown");
    // S9: never keep /pin or /setpin messages, even in memory.
    if (content && content.length > 10 && !/^\/(set)?pin\b/i.test(content.trim())) {
      // messageId is captured for the reply-quote gate (item 3), so a send with no
      // replyTo can be quoted back to the message it answers.
      const messageId = event?.messageId ?? ctx?.messageId ?? null;
      lastInbound.set(convId, { content, timestamp: Date.now(), messageId });
      // Cleanup old entries
      for (const [key, val] of lastInbound) {
        if (Date.now() - val.timestamp > INBOUND_TTL_MS) lastInbound.delete(key);
      }
    }
  });

  // ============================================================
  // HOOK 3: before_tool_call — PARROT + ACK gate (real send path)
  // The message_sending hook below is dead on Alfred's real send paths, so the
  // parrot/ack BLOCK is enforced here, the same hook the spam-guard uses. Both
  // handlers compose safely: before_tool_call block is sticky (first block wins,
  // remaining handlers are skipped), and neither rewrites params, so no conflict.
  // Shadow mode (config.parrotShadowMode, default true): log detections but do NOT
  // block, so we can verify no false positives on legit replies before enforcing.
  // FAIL-OPEN: the gateway runs this hook fail-closed, so every path returns void
  // (allow) on any error — a guard bug must never silence a real send.
  // ============================================================
  api.on("before_tool_call", (event, ctx) => {
    try {
      const p = event?.params || {};
      const tn = String(event?.toolName || "").toLowerCase();
      if (!tn.includes("message") || p.action !== "send") return; // not a chat send: allow
      const content = String(p.message || "");
      const trimmed = content.trim();
      if (!trimmed || trimmed.length < 20) return; // too short to be parroting

      const convId = chatIdOf(p.target);
      const inbound = lastInbound.get(convId);
      let detection = null;

      if (inbound && (Date.now() - inbound.timestamp < INBOUND_TTL_MS)) {
        const overlap = calculateOverlap(extractKeywords(inbound.content), extractKeywords(content));
        if (overlap > 0.6 && trimmed.length < 500) {
          detection = { kind: "parrot", overlap: Math.round(overlap * 100) };
        } else if (overlap > 0.4 && trimmed.length < 300) {
          // Moderate overlap: warn only, never block (matches original behavior).
          logGuard({ event: "parrot_warn", convId, overlapPct: Math.round(overlap * 100), preview: trimmed.slice(0, 100) });
        }
      }
      if (!detection && PURE_ACK_RE.test(trimmed) && trimmed.length < 80) {
        detection = { kind: "ack" };
      }
      if (!detection) return;

      // Automation exemption (Sami msg 2101 #1): cron/heartbeat deliveries can
      // legitimately echo their trigger's keywords (reminder cards, digests) and
      // must not be parrot-blocked. Chat replies (trigger=user) are NOT stamped,
      // so this exempts ONLY automation-sourced sends; parrot stays enforced for
      // ordinary replies. Logged as a distinct event so the exemption is auditable.
      const sessionKey = ctx?.sessionKey ?? null;
      if (sessionKey && isAutomationSession(sessionKey)) {
        logGuard({
          event: "parrot_automation_exempt", kind: detection.kind,
          overlapPct: detection.overlap ?? null, convId,
          toolName: event?.toolName, preview: trimmed.slice(0, 120),
        });
        return; // automation send: allow
      }

      const cfg = readGuardConfig();
      const shadow = cfg.parrotShadowMode !== false; // default: shadow ON
      logGuard({
        event: shadow ? "shadow_detect" : "block", kind: detection.kind,
        overlapPct: detection.overlap ?? null, convId,
        toolName: event?.toolName, preview: trimmed.slice(0, 120), shadow,
      });
      if (shadow) return; // shadow window: observe only, allow the send
      return { block: true, blockReason: "safety-guardrails: " + detection.kind };
    } catch (e) {
      logGuard({ event: "error", via: "before_tool_call", error: String(e?.message || e) });
      return; // FAIL-OPEN: never block a send on a guard bug
    }
  });

  // ============================================================
  // HOOK 3c: before_tool_call — BANNED-PHRASE scan (rule a, AGENTS.md HARD rule 7)
  // Blocks outbound sends containing self-incriminating phrases that leaked into
  // real client chats. Shadow (config.bannedPhraseShadowMode, default true): log the
  // hit and allow, so we verify zero false positives before enforcing. Own handler
  // so it runs on every send independent of the parrot early-returns.
  // FAIL-OPEN: every path returns void/params on error, never throws.
  // ============================================================
  api.on("before_tool_call", (event, _ctx) => {
    try {
      const p = event?.params || {};
      const tn = String(event?.toolName || "").toLowerCase();
      if (!tn.includes("message") || p.action !== "send") return; // not a chat send
      const content = String(p.message || "");
      if (!content.trim()) return;
      const m = content.match(BANNED_PHRASE_RE);
      if (!m) return;
      const cfg = readGuardConfig();
      const shadow = cfg.bannedPhraseShadowMode !== false; // default: shadow ON
      logGuard({
        event: shadow ? "bannedphrase_detect" : "bannedphrase_block",
        match: m[0], convId: chatIdOf(p.target), toolName: event?.toolName,
        preview: content.trim().slice(0, 120), shadow,
      });
      if (shadow) return; // shadow: log only, allow the send
      return { block: true, blockReason: "safety-guardrails: banned phrase (" + m[0] + ")" };
    } catch (e) {
      logGuard({ event: "error", via: "before_tool_call_bannedphrase", error: String(e?.message || e) });
      return; // FAIL-OPEN
    }
  });

  // ============================================================
  // HOOK 3d: before_tool_call — NO-UNSOLICITED-OFFERS scan (rule d)
  // Blocks outbound "Want me to X?" / "Should I…?" offer menus. Shadow
  // (config.offersShadowMode, default true): log + allow. Own handler, fail-open.
  // ============================================================
  api.on("before_tool_call", (event, _ctx) => {
    try {
      const p = event?.params || {};
      const tn = String(event?.toolName || "").toLowerCase();
      if (!tn.includes("message") || p.action !== "send") return; // not a chat send
      const content = String(p.message || "");
      if (!content.trim()) return;
      const hit = matchOffer(content);
      if (!hit) return;
      const cfg = readGuardConfig();
      const convId = chatIdOf(p.target);
      if (isDevThreadExempt(convId, p.threadId, cfg)) {
        // Meta-mention in a dev/rules thread: we quote the tokens here. Log it as
        // exempt (not a detect) so first-day counts reflect only real client hits.
        logGuard({ event: "offer_exempt", match: hit, convId, threadId: p.threadId ?? null, preview: content.trim().slice(0, 120) });
        return;
      }
      const shadow = cfg.offersShadowMode !== false; // default: shadow ON
      logGuard({
        event: shadow ? "offer_detect" : "offer_block", match: hit,
        convId, toolName: event?.toolName,
        preview: content.trim().slice(0, 120), shadow,
      });
      if (shadow) return; // shadow: log only, allow the send
      return { block: true, blockReason: "safety-guardrails: unsolicited offer (" + hit + ")" };
    } catch (e) {
      logGuard({ event: "error", via: "before_tool_call_offers", error: String(e?.message || e) });
      return; // FAIL-OPEN
    }
  });

  // ============================================================
  // HOOK 3e: before_tool_call — NO-INSERT-INTO-HUMAN-TO-HUMAN scan (rule f)
  // Blocks outbound re-draft / repost / "you could say…" that inserts Alfred into a
  // human<->human exchange. Shadow (config.insertShadowMode, default true): log +
  // allow. Own handler, fail-open. Highest false-positive risk of the batch.
  // ============================================================
  api.on("before_tool_call", (event, _ctx) => {
    try {
      const p = event?.params || {};
      const tn = String(event?.toolName || "").toLowerCase();
      if (!tn.includes("message") || p.action !== "send") return; // not a chat send
      const content = String(p.message || "");
      if (!content.trim()) return;
      const hit = matchInsert(content);
      if (!hit) return;
      const cfg = readGuardConfig();
      const convId = chatIdOf(p.target);
      if (isDevThreadExempt(convId, p.threadId, cfg)) {
        logGuard({ event: "insert_exempt", match: hit, convId, threadId: p.threadId ?? null, preview: content.trim().slice(0, 120) });
        return;
      }
      const shadow = cfg.insertShadowMode !== false; // default: shadow ON
      logGuard({
        event: shadow ? "insert_detect" : "insert_block", match: hit,
        convId, toolName: event?.toolName,
        preview: content.trim().slice(0, 120), shadow,
      });
      if (shadow) return; // shadow: log only, allow the send
      return { block: true, blockReason: "safety-guardrails: human-to-human insert (" + hit + ")" };
    } catch (e) {
      logGuard({ event: "error", via: "before_tool_call_insert", error: String(e?.message || e) });
      return; // FAIL-OPEN
    }
  });

  // ============================================================
  // HOOK 3f: before_tool_call — NARRATION / SELF-STATUS scan ("Speaks His
  // Thoughts", Sami msg 2055). Blocks outbound sends where Alfred narrates his own
  // completed internal actions or asserts self-status ("Done — flipped…", "Posted
  // the card", "Saved to memory", "memory now reflects…", "all flags enforced").
  // The addressing/rate gates (spam-guard decide()) structurally cannot catch this
  // content class, so it runs here on EVERY gated send regardless of the allow
  // reason. Shadow (config.narrationShadowMode, default true): log + allow — this is
  // the highest false-positive risk rule, so verify a clean window before enforcing.
  // Dev-thread exemption applies (we quote these tokens while discussing them).
  // Own handler, FAIL-OPEN.
  // ============================================================
  api.on("before_tool_call", (event, _ctx) => {
    try {
      const p = event?.params || {};
      const tn = String(event?.toolName || "").toLowerCase();
      if (!tn.includes("message") || p.action !== "send") return; // not a chat send
      const content = String(p.message || "");
      if (!content.trim()) return;
      const hit = matchNarration(content);
      if (!hit) return;
      const cfg = readGuardConfig();
      const convId = chatIdOf(p.target);
      if (isDevThreadExempt(convId, p.threadId, cfg)) {
        logGuard({ event: "narration_exempt", match: hit, convId, threadId: p.threadId ?? null, preview: content.trim().slice(0, 120) });
        return;
      }
      const shadow = cfg.narrationShadowMode !== false; // default: shadow ON
      logGuard({
        event: shadow ? "narration_detect" : "narration_block", match: hit,
        convId, toolName: event?.toolName,
        preview: content.trim().slice(0, 120), shadow,
      });
      if (shadow) return; // shadow: log only, allow the send
      return { block: true, blockReason: "safety-guardrails: narration/self-status (" + hit + ")" };
    } catch (e) {
      logGuard({ event: "error", via: "before_tool_call_narration", error: String(e?.message || e) });
      return; // FAIL-OPEN
    }
  });

  // ============================================================
  // HOOK 3b: before_tool_call — REPLY-QUOTE + CHAR-CAP (item 3)
  // Separate handler so it runs on EVERY send (the parrot gate above early-returns
  // on short/non-matching sends). Composes with the parrot + spam-guard gates: a
  // block upstream is sticky (this handler is skipped); on allow, the params this
  // returns win via lastDefined (the other gates return no params).
  //   reply-quote: on a send with no replyTo but a recent inbound (with a messageId)
  //     for this chat, quote it. SHADOW (config.replyQuoteShadowMode, default true):
  //     LOG what it WOULD quote, do NOT rewrite — verify targeting before enforcing,
  //     because a standalone update would mis-quote the last inbound.
  //   char-cap: LOG every send over config.charCap (default 100). SHADOW-ONLY, never
  //     trims — trimming risks mangling replies (Darren's call); 600 = hard ceiling.
  // FAIL-OPEN: every path returns void/params, never throws or blocks.
  // ============================================================
  api.on("before_tool_call", (event, ctx) => {
    try {
      let p = event?.params || {};
      const tn = String(event?.toolName || "").toLowerCase();
      if (!tn.includes("message") || p.action !== "send") return; // not a chat send
      // Only host-owned message tools accept parameter rewrites. Native prefixed
      // MCP tools reach this same host broker later; do not rewrite native inputs.
      const targetChannel = String(p.target || "").match(/^([a-z][a-z0-9_-]*):/i)?.[1];
      const destinationChannel = p.channel || targetChannel || ctx?.requester?.channel
        || (String(ctx?.sessionKey || "").includes(":telegram:") ? "telegram" : undefined);
      const telegram = destinationChannel === "telegram";
      const correction = tn === "message" && telegram ? normalizeDeliveryInference(p.message) : null;
      const contentChanged = correction?.changed === true;
      if (contentChanged) {
        p = { ...p, message: correction.text };
        logGuard({ event: "delivery_inference_corrected", via: "message_tool", reasons: correction.reasons });
      }
      const content = String(p.message || "");
      const trimmed = content.trim();
      if (!trimmed) return;
      const cfg = readGuardConfig();
      const convId = chatIdOf(p.target);

      // char-cap shadow-log (no trim, ever)
      const cap = Number(cfg.charCap) > 0 ? Number(cfg.charCap) : 100;
      if (trimmed.length > cap) {
        logGuard({ event: "charcap_over", len: trimmed.length, cap, convId, preview: trimmed.slice(0, 120) });
      }

      // reply-quote enforce (shadow first)
      const hasReply = p.replyTo != null || p.reply_to != null;
      if (!hasReply) {
        const inbound = lastInbound.get(convId);
        if (inbound && inbound.messageId != null && (Date.now() - inbound.timestamp < INBOUND_TTL_MS)) {
          const shadow = cfg.replyQuoteShadowMode !== false; // default: shadow ON
          logGuard({
            event: shadow ? "replyquote_shadow" : "replyquote_rewrite",
            convId, wouldQuote: String(inbound.messageId), shadow, preview: trimmed.slice(0, 80),
          });
          if (!shadow) return { params: { ...p, replyTo: String(inbound.messageId) } };
        }
      }
      return contentChanged ? { params: p } : undefined;
    } catch (e) {
      logGuard({ event: "error", via: "before_tool_call_item3", error: String(e?.message || e) });
      return; // FAIL-OPEN
    }
  });

  // Automatic replies normalize before channel delivery and durable enqueue.
  // Preserve all routing, reply, presentation and media metadata.
  api.on("reply_payload_sending", (event, ctx) => {
    if ((event?.channel ?? ctx?.channelId) !== "telegram") return;
    const correction = normalizeDeliveryInference(event?.payload?.text);
    if (!correction.changed) return;
    logGuard({ event: "delivery_inference_corrected", via: "reply_payload", reasons: correction.reasons });
    return { payload: { ...event.payload, text: correction.text } };
  });

  // ============================================================
  // HOOK 4: message_sending — FORMAT ENFORCEMENT (pre-send)
  // NOTE: this hook is DEAD on Alfred's real send paths (both bypass
  // deliverOutboundPayloads). The parrot + ack BLOCK was ported to the
  // before_tool_call gate above. Only the blank-line format-fixes remain here,
  // pending re-homing to before_tool_call in the char-rules item. Left in place
  // as a no-op documenting intent; it never fires live today.
  // ============================================================
  api.on("message_sending", (event, ctx) => {
    const content = event?.content || "";
    const to = event?.to || "";

    // Skip empty, NO_REPLY, HEARTBEAT_OK, very short messages
    if (!content || content.trim() === "NO_REPLY" || content.trim() === "HEARTBEAT_OK") return;
    if (content.trim().length < 20) return;

    // Only enforce on Telegram channels (where Darren's rules apply)
    const channel = ctx?.channelId || "";
    if (channel !== "telegram") return;

    let modified = content;
    let fixes = [];

    // ---- FIX 1: Remove blank lines between section headers and first numbered point ----
    // Pattern: **A) HEADER**\n\n1. → **A) HEADER**\n1.
    // Also catches: **HEADER**\n\n1.
    const headerThenBlankLine = /(\*\*[A-Z][^*]*\*\*)\n\n+(\d+\.)/g;
    if (headerThenBlankLine.test(modified)) {
      modified = modified.replace(headerThenBlankLine, "$1\n$2");
      fixes.push("removed blank line(s) between header and first point");
    }

    // ---- FIX 2: Remove extra blank lines between numbered points ----
    // Pattern: 1. text\n\n2. text → 1. text\n2. text
    const blankBetweenPoints = /(\d+[A-Za-z]?\..+)\n\n+(\d+[A-Za-z]?\.)/g;
    if (blankBetweenPoints.test(modified)) {
      modified = modified.replace(blankBetweenPoints, "$1\n$2");
      fixes.push("removed blank lines between numbered points");
    }

    // ---- FIX 3: Ensure only ONE blank line between sections ----
    // Pattern: text\n\n\n**B) → text\n\n**B)
    const multiBlankBeforeHeader = /\n{3,}(\*\*[A-Z])/g;
    if (multiBlankBeforeHeader.test(modified)) {
      modified = modified.replace(multiBlankBeforeHeader, "\n\n$1");
      fixes.push("reduced multiple blank lines before header to one");
    }

    if (fixes.length > 0) {
      console.log("[safety-guardrails] FORMAT FIX on outbound to=" + to + ": " + fixes.join(", "));
      return { content: modified };
    }

    // No changes needed
    return;
  });

  // ============================================================
  // HOOK 5: message_sent — logging (post-send)
  // ============================================================
  const networkRetry = createNetworkRetry({ log: logGuard });
  api.on("message_sent", (event, _ctx) => {
    try { networkRetry.onSent(event, _ctx); } catch (e) { logGuard({ event: "error", via: "network_retry", error: String(e?.message || e) }); }
    const to = event?.to || "unknown";
    const channelId = event?.channelId || "unknown";
    const success = event?.success ?? "unknown";
    const len = event?.content?.length || 0;
    console.log("[safety-guardrails] Message sent to=" + to + " channel=" + channelId + " success=" + success + " length=" + len);
  });

  registerSubjectReplyPolicy(api, {log:logGuard});
  registerLoosePostGuard(api, { log: logGuard, isAutomationSession: () => isAutomationSession, reminders, networkRetry, unsolicitedLimit: createUnsolicitedLimit({ log: logGuard }) });
  const gcfg = readGuardConfig();
  console.log(`[safety-guardrails] registered ✓ (before_tool_call parrot/ack gate, shadow=${gcfg.parrotShadowMode !== false}; reply-quote shadow=${gcfg.replyQuoteShadowMode !== false}; char-cap=${Number(gcfg.charCap) > 0 ? Number(gcfg.charCap) : 100} shadow-log; banned-phrase shadow=${gcfg.bannedPhraseShadowMode !== false}; offers shadow=${gcfg.offersShadowMode !== false}; insert shadow=${gcfg.insertShadowMode !== false}; narration shadow=${gcfg.narrationShadowMode !== false})`);
}

export default { register };
