// The one definition of Alfred's interim status line ("Working on it: …, ~5 min."): a promise of work, not a result or a
// question. The alfred-coding-bridge owns it; ~/AlfredCode/Alfred-System/extensions/safety-guardrails/interim-status.mjs is a verbatim
// copy (that extension may not import another plugin's files). Both test suites check the copies are identical and run
// INTERIM_VECTORS. Change it here, then copy the file there.
//
// DRO 2026-11-07 ("it's not worth a ping to read"; chat -1001719772955 msgs 1094-1100): such a line goes into the owner's
// comment instead of out as a comment, and a turn that ends on one without starting a worker is sent back to do the work.
// Deliberately narrow, and when unsure it is not interim (the line is posted): a short, single-paragraph line with no
// question, link, code or opening verdict word that either opens with an explicit working-on-it phrase, or opens with an action
// ("Making …", "Checking …") and names a time estimate ("~5 min", "About 10 minutes"), or opens with a checking verb and
// trails off ("Checking…").
const STRONG = /^(?:working on (?:it|this|that)|on it\b|still (?:working|checking|looking|on it)|give me (?:a|one|\d)|one (?:moment|sec)|hold on|bear with me|i[’']?(?:m|ll be) (?:on it|working on|checking|looking (?:into|at)|auditing|digging|investigating|reviewing|pulling|going through|setting up|running|tracing)|i[’']?ll (?:check|look into|dig into|investigate|audit|get back to you)|let me (?:check|look|dig|pull|verify|investigate|trace|see what))/iu;
const ACTION = /^(?!(?:no|some|any|every)thing\b|morning\b|evening\b|during\b|according\b)\p{L}{3,}ing\b/iu;
const CHECKING = /^(?:checking|looking (?:into|at)|investigating|auditing|digging into|reviewing|tracing|pulling)\b/iu;
const ESTIMATE = /(?:~\s*|\b(?:about|roughly|around|under|within|approx(?:imately)?|eta|in)\s+)\d+(?:\s*[-–]\s*\d+)?\s*(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b(?!\s+ago\b)/iu;
// A result opens with its verdict ("Live", "Done.", "**Verified**", "No."); the same words inside a status line ("the live
// login block", 2026-11-08 msg 11892) do not make it a result.
const RESULT = /^(?:verified|done|live|tested|fixed|confirmed|no|yes)\b/iu;
export function isInterimStatus(content) {
  const body = String(content ?? '').replace(/<footer>[\s\S]*<\/footer>\s*$/u, '').replace(/^[\s*_>]+/u, '').trim();
  if (!body || body.length > 240 || body.includes('?') || /\n\s*\n|```|https?:\/\//u.test(body) || body.split('\n').length > 2) return false;
  if ((body.match(/[.!](?:\s+\p{Lu}|\s*$)/gu) ?? []).length > 2 || RESULT.test(body)) return false;
  return STRONG.test(body) || ACTION.test(body) && ESTIMATE.test(body) || CHECKING.test(body) && /(?:…|\.\.\.)$/u.test(body);
}
/** Shared test vectors: [text, isInterim]. The live texts are from chat -1001719772955 (2026-11-07). */
export const INTERIM_VECTORS = Object.freeze([
  ['Working on it: checking whether newer transactions are missing from the data or being hidden by the site, ~5 min.', true],
  ['Checking who received that $151 and pulling the payment evidence, ~5 min.', true],
  ['Making declined amounts red, with a “Declined” note and the actual reason/code where available. About 10 minutes.', true],
  ['Fixing Adam’s routing and the shared rule…, about 10 minutes.', true],
  ['Setting up push notifications now, roughly 20–30 minutes.', true],
  ['Checking the actual $150 transaction status, ~5 min. The screenshot alone doesn’t prove the card was debited.', true],
  ['I’m auditing the ledger now.', true],
  ['Checking…', true],
  ['Found it: the site hides rows older than 90 days.', false],
  ['Working on it — should I include March?', false],
  ['Checking the logs shows the job failed at 3am.', false],
  ['Running the tests took 5 minutes and all passed.', false],
  ['Nothing changed in about 5 minutes.', false],
  ['Let me know if you need more.', false],
  ['Working on it.\n\nHere is the full table so far:', false],
  ['Done. The report is attached. Totals match. Nothing else changed.', false],
  ['On it: https://example.com/report', false],
  ['Pushing it live now, ~2 min.', true],
  ['Checking the live login block and repairing the cause now, about 10 minutes.', true],
  ['Live. Tested on the phone in about 2 minutes.', false],
  ['No. That $150 attempt was declined, about 5 minutes after the first.', false],
  ['**Verified**\n1. Checking took about 5 minutes.', false],
]);
