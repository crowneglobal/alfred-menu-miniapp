import { matchNarration, matchOffer, matchInsert, isDevThreadExempt } from "./index.js";

let pass = 0, fail = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log(`  ok  ${name}`); }
  else { fail++; console.error(`FAIL  ${name}`); }
}

// ---- POSITIVES: real "Speaks His Thoughts" leaks must match ----
console.log("== narration positives (must match) ==");
const positives = [
  "Done — flipped the flag to enforce.",
  "Done. Posted the card to the group.",
  "I've flipped standingScope to false.",
  "I have saved that to memory.",
  "I already logged the incident.",
  "I updated the config successfully.",
  "Posted the card to Rocstars.",
  "Posted it to the BHC group.",
  "Saved to memory.",
  "Saved that to the ledger.",
  "Logged — will follow up tomorrow.",
  "Logged: incident 332.",
  "Filed the bug under BHC.",
  "Recorded the transaction in MST.",
  "Tracked it in the DRC list.",
  "Added it to the memory index.",
  "Memory now reflects the new state.",
  "memory reflects the flip.",
  "All flags are enforced.",
  "All rules flipped live.",
  "Spam is sealed.",
  "The guard state is now enforced.",
  "Reported to Sami for the record.",
  "Flagged to Darren.",
  "Actions this turn: flipped two flags.",
  "not calling the send tool this turn",
  // non-participation / silence announcements (Sami msg 2074)
  "Holding silent — no new ask.",
  "Holding silent.",
  "Already addressed in msg 2071. Holding silent — no new ask.",
  "Staying quiet this turn.",
  "Standing by.",
  "No response needed.",
  "No reply warranted here.",
  "No action needed on my end.",
  "Not responding — nothing was asked.",
  "I'll hold silent until Sami confirms.",
  "I'll stay quiet on this one.",
  // "not addressed to me / I stay out" non-participation (Sami msg 2093)
  "Holding. That's a Sami→DRO exchange about my memory architecture — addressed to DRO, not to me. No direct question for me, so I stay out per the not-addressed rule.",
  "Holding. Not my call.",
  "That's not a request to me.",
  "No direct question for me here.",
  "This isn't addressed to me.",
  "Addressed to Darren, not to me.",
  "So I stay out.",
  // guard-mechanics meta-narration (Sami msg 2131, Kraken leak 17:55)
  "Logged. That was my miss, the \"holding silent\" note is internal and should never reach the thread. Fixed: when I'm not responding I go fully blank, no meta-notes.",
  "when I'm not responding I go fully blank, no meta-notes.",
  "That note should never reach the thread.",
  "(holding silent — question directed to Josh, not me)",
];
for (const t of positives) ok(`match: "${t.slice(0, 48)}"`, matchNarration(t) != null);

// ---- NEGATIVES: plain factual answers / questions must NOT match ----
console.log("== narration negatives (must NOT match) ==");
const negatives = [
  "The meeting is at 3pm tomorrow.",
  "Bitcoin is trading around 62k.",
  "Yes, that group has three topics.",
  "The car limit is 600 per the spec.",
  "Fiorella asked about the invoice.",
  "It looks like the flag was never set.",  // discussion, not a completed self-report
  "Can you confirm the destination first?",
  "What time works for you?",
  "Darren wants the card in the Sabana group.", // states a want, not a self-action
  "The QBO case number is 25-000053-0283-PE.",
  "He posted the photo, not me.",           // third-person, not first-person self-status
  "Sami reported a bug earlier.",           // someone else reported, not Alfred-to-boss
  "The flags in the config file are booleans.",
  "Here is the summary you asked for.",
  // silence-class false-positive guards (must NOT match)
  "Recommend staying put in Calgary for now.",
  "I'll hold your table until 5pm.",
  "No response from the airline yet.",
  "The kids were quiet all afternoon.",
  "He's holding the reservation for you.",
  // guard-mechanics FP guards: legit client self-corrections/content must NOT match
  "That was my mistake on the fee, sorry.",
  "The screen goes blank when the app crashes.",
  "Fair, I'll take the correction — you're right that I overcalled it.",
];
for (const t of negatives) ok(`no-match: "${t.slice(0, 48)}"`, matchNarration(t) == null);

// ---- edge: empty / whitespace ----
console.log("== narration edges ==");
ok("empty string no-match", matchNarration("") == null);
ok("whitespace no-match", matchNarration("   \n  ") == null);

// ---- dev-thread exemption (same helper the other rules use) ----
console.log("== dev-thread exemption ==");
const cfg = { metaMentionExemptConvIds: ["-1003547617051"], metaMentionExemptThreadKeys: ["-1000:81"] };
ok("exempt conv id", isDevThreadExempt("-1003547617051", 5, cfg) === true);
ok("exempt thread key", isDevThreadExempt("-1000", 81, cfg) === true);
ok("non-exempt conv", isDevThreadExempt("-1009999", 1, cfg) === false);

// ---- sanity: sibling matchers still importable + distinct ----
console.log("== sibling matchers intact ==");
ok("offer still matches", matchOffer("Want me to fix it?") != null);
ok("insert still matches", matchInsert("Here's a cleaner version") != null);
ok("narration ignores a plain offer", matchNarration("Want me to fix it?") == null);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
