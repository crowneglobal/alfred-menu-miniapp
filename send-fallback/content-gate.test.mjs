import { contentGate } from "./index.js";
import { matchNarration, matchOffer, matchInsert, isDevThreadExempt, matchSilencePreamble, matchPreambleStrip } from "../safety-guardrails/index.js";

let pass = 0, fail = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log(`  ok  ${name}`); }
  else { fail++; console.error(`FAIL  ${name}`); }
}

// Real shared matchers — the same objects the relay path loads at runtime.
const matchers = { matchNarration, matchOffer, matchInsert, isDevThreadExempt, matchSilencePreamble, matchPreambleStrip };

// Base guardrails config: all rules ENFORCING (shadow=false), cap 100, one dev-exempt conv.
const gcfgEnforce = {
  charCap: 100,
  narrationShadowMode: false, offersShadowMode: false, insertShadowMode: false,
  metaMentionExemptConvIds: ["-1003547617051"], metaMentionExemptThreadKeys: [],
};
const NARR = "Sami's message is a wrap-up to DRO closing out the spam work — not a request to me, no action required. Holding.";
const CLIENT = "-1009999999"; // not dev-exempt

// ---- master shadow ON (relayContentShadowMode=true): detect only, never suppress ----
console.log("== master shadow ON → detect, no suppress ==");
let r = contentGate(matchers, gcfgEnforce, true, { content: NARR, conv: CLIENT, threadId: null });
ok("narration detected", r.rule === "narration" && r.hit != null);
ok("shadow ON → not suppressed", r.suppress === false);

// ---- master shadow OFF + per-rule enforcing + non-exempt → SUPPRESS ----
console.log("== master OFF + rule enforcing + client → suppress ==");
r = contentGate(matchers, gcfgEnforce, false, { content: NARR, conv: CLIENT, threadId: null });
ok("narration suppressed", r.suppress === true && r.rule === "narration");

// ---- master OFF but per-rule STILL shadow → do NOT suppress (consistency w/ MCP path) ----
console.log("== per-rule shadow keeps relay open ==");
const gcfgRuleShadow = { ...gcfgEnforce, narrationShadowMode: true };
r = contentGate(matchers, gcfgRuleShadow, false, { content: NARR, conv: CLIENT, threadId: null });
ok("rule shadow → detected", r.rule === "narration");
ok("rule shadow → not suppressed", r.suppress === false);

// ---- dev-thread exempt: narration NO LONGER honors exemption on relay (Sami 2146) ----
console.log("== dev-thread exempt: narration overrides, suppresses ==");
r = contentGate(matchers, gcfgEnforce, false, { content: NARR, conv: "-1003547617051", threadId: 81 });
ok("narration suppressed even in dev-exempt conv", r.rule === "narration" && r.suppress === true && r.exempt === false);
// any topic in the dev group (conv-level exemption) — still suppresses narration
r = contentGate(matchers, gcfgEnforce, false, { content: NARR, conv: "-1003547617051", threadId: 99 });
ok("narration suppressed in dev-group Memory topic too", r.suppress === true);
// restore-flag brings back old honor-exempt behavior
const gcfgHonor = { ...gcfgEnforce, narrationHonorsDevExempt: true };
r = contentGate(matchers, gcfgHonor, false, { content: NARR, conv: "-1003547617051", threadId: 81 });
ok("narrationHonorsDevExempt:true → exempt, not suppressed", r.exempt === true && r.suppress === false);
// insert STILL honors dev-thread exemption (only narration overrides)
r = contentGate(matchers, gcfgEnforce, false, { content: "Here's a cleaner version", conv: "-1003547617051", threadId: 81 });
ok("insert still exempt in dev thread", r.rule === "insert" && r.exempt === true && r.suppress === false);

// ---- offers path-exempt on relay (Sami 2138); insert still enforces ----
console.log("== offer relay-path exempt + insert enforces ==");
r = contentGate(matchers, gcfgEnforce, false, { content: "Want me to fix it?", conv: CLIENT, threadId: null });
ok("offer detected but NOT suppressed (path-exempt)", r.rule === "offer" && r.pathExempt === true && r.suppress === false);
r = contentGate(matchers, gcfgEnforce, false, { content: "Here's a cleaner version", conv: CLIENT, threadId: null });
ok("insert still suppressed", r.rule === "insert" && r.suppress === true);

// ---- offerRelayExempt:false → offer re-enforces on relay ----
console.log("== offer re-enforce when scoping off ==");
const gcfgOfferOn = { ...gcfgEnforce, offerRelayExempt: false };
r = contentGate(matchers, gcfgOfferOn, false, { content: "Want me to fix it?", conv: CLIENT, threadId: null });
ok("offer suppressed when offerRelayExempt=false", r.rule === "offer" && r.suppress === true);

// ---- offer tail on a narration msg: narration still fires first (offer exemption doesn't shield narration) ----
console.log("== narration+offer combo still suppresses on narration ==");
r = contentGate(matchers, gcfgEnforce, false, { content: NARR + " Want me to close it out?", conv: CLIENT, threadId: null });
ok("narration wins, suppressed", r.rule === "narration" && r.suppress === true);

// ---- plain factual answer → no rule, no suppress, relays ----
console.log("== clean answer passes ==");
r = contentGate(matchers, gcfgEnforce, false, { content: "The meeting is at 3pm tomorrow.", conv: CLIENT, threadId: null });
ok("no rule", r.rule === null);
ok("not suppressed", r.suppress === false);

// ---- char-cap: measure only, never suppresses ----
console.log("== char-cap measure-only ==");
const LONG = "x".repeat(250);
r = contentGate(matchers, gcfgEnforce, false, { content: LONG, conv: CLIENT, threadId: null });
ok("over-cap length reported", r.over === 250);
ok("length alone does not suppress", r.suppress === false && r.rule === null);

// ---- silence-preamble (Sami 2185, leaks #7-9): shadow-first, detect but never suppress ----
console.log("== silence-preamble shadow-first ==");
const SILENCE = "Nothing for me. Silent.";
// default cfg (no silencePreambleShadowMode key) → treated as shadow (true) → detect, no suppress
r = contentGate(matchers, gcfgEnforce, false, { content: SILENCE, conv: CLIENT, threadId: null });
ok("silence_preamble detected", r.rule === "silence_preamble" && r.hit != null);
ok("shadow default → not suppressed", r.suppress === false && r.ruleShadow === true);
// flip enforcing → suppress on client
const gcfgSilenceOn = { ...gcfgEnforce, silencePreambleShadowMode: false };
r = contentGate(matchers, gcfgSilenceOn, false, { content: SILENCE, conv: CLIENT, threadId: null });
ok("enforcing → suppressed", r.rule === "silence_preamble" && r.suppress === true);
// dev-thread does NOT shield silence_preamble (same override as narration)
r = contentGate(matchers, gcfgSilenceOn, false, { content: SILENCE, conv: "-1003547617051", threadId: 81 });
ok("suppressed even in dev-exempt conv", r.suppress === true && r.exempt === false);
// restore-flag brings back honor-exempt
const gcfgSilenceHonor = { ...gcfgSilenceOn, narrationHonorsDevExempt: true };
r = contentGate(matchers, gcfgSilenceHonor, false, { content: SILENCE, conv: "-1003547617051", threadId: 81 });
ok("narrationHonorsDevExempt → exempt, not suppressed", r.exempt === true && r.suppress === false);
// clean factual answer still passes (no silence rule)
r = contentGate(matchers, gcfgSilenceOn, false, { content: "The meeting is at 3pm tomorrow.", conv: CLIENT, threadId: null });
ok("clean answer not flagged", r.rule === null && r.suppress === false);

// ---- preamble-strip (Sami 2189, leaks #7-8): narration lead-in glued to a real answer ----
console.log("== preamble-strip: split lead-in, keep answer ==");
const GLUED = "Nothing for me. The invoice total is $4,200 due Friday.";
const KEPT = "The invoice total is $4,200 due Friday.";
// default (shadow) → detect, log wouldStrip vs keptBody, DO NOT rewrite/suppress
r = contentGate(matchers, gcfgEnforce, false, { content: GLUED, conv: CLIENT, threadId: null });
ok("preamble_strip detected", r.rule === "preamble_strip" && r.strip === "Nothing for me.");
ok("kept body captured", r.keptBody === KEPT);
ok("shadow → no rewrite, no suppress", r.strippedContent === null && r.suppress === false);
// enforce → rewrite relay to the kept body, still not a suppress
const gcfgStripOn = { ...gcfgEnforce, preambleStripShadowMode: false };
r = contentGate(matchers, gcfgStripOn, false, { content: GLUED, conv: CLIENT, threadId: null });
ok("enforce → strippedContent is the body", r.strippedContent === KEPT && r.suppress === false);
// dev-thread does NOT shield the strip (override like narration)
r = contentGate(matchers, gcfgStripOn, false, { content: GLUED, conv: "-1003547617051", threadId: 81 });
ok("strip applies even in dev-exempt conv", r.strippedContent === KEPT && r.exempt === false);
// restore-flag honors dev exemption
const gcfgStripHonor = { ...gcfgStripOn, narrationHonorsDevExempt: true };
r = contentGate(matchers, gcfgStripHonor, false, { content: GLUED, conv: "-1003547617051", threadId: 81 });
ok("narrationHonorsDevExempt → exempt, no rewrite", r.exempt === true && r.strippedContent === null);
// a PURE self-status note (no real body) is NOT a strip — silence_preamble suppresses it whole
r = contentGate(matchers, gcfgStripOn, false, { content: "Nothing for me. Silent.", conv: CLIENT, threadId: null });
ok("pure self-status → silence_preamble, not strip", r.rule === "silence_preamble");
// a clean answer with no narration lead-in is untouched
r = contentGate(matchers, gcfgStripOn, false, { content: "The meeting is at 3pm tomorrow.", conv: CLIENT, threadId: null });
ok("clean answer → no strip rule", r.rule === null && r.strippedContent === null);

// ---- fail-open: no matchers engine → no-op, relay proceeds ----
console.log("== fail-open ==");
r = contentGate(null, gcfgEnforce, false, { content: NARR, conv: CLIENT, threadId: null });
ok("null engine → no suppress", r.suppress === false && r.rule === null);
r = contentGate({}, gcfgEnforce, false, { content: NARR, conv: CLIENT, threadId: null });
ok("engine missing matchNarration → no suppress", r.suppress === false);

// ---- empty / whitespace ----
console.log("== edges ==");
r = contentGate(matchers, gcfgEnforce, false, { content: "   \n ", conv: CLIENT, threadId: null });
ok("whitespace → no rule", r.rule === null && r.suppress === false);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
