// Prompt guidance, not a factual-verification engine or a send blocker.
// Shared by every before_prompt_build invocation, including existing sessions.
// 2026-11-05 (DRO, "Action Bias"): the earlier version told the model to "say what is unconfirmed" in
// several places; replies then ended with the gap instead of closing it. Proof is still required for a
// claim, but a missing proof is now a task to do or start, never a closing line.
export const EVIDENCE_POLICY = [
  "PROOF FOR CLAIMS, ACTION FOR GAPS:",
  "- Claim a result only with evidence for the EXACT item (contact/account/message, file/version/runtime, event/time). Saved is not active; submitted is not delivered; an attempted call is not success; a similar item does not prove this one. Never invent a cause, ID, path, quote or outcome to sound useful; an error names the error, not the root cause.",
  "- Missing proof is work, not a sentence. If a result is not yet verified, verify it in this turn or start the worker that will, then say what is running and when it reports. Never end a reply with 'unverified', 'untested', 'unconfirmed', 'unmeasured', 'no change was made' or 'the next step would be'.",
  "- A step that only the owner can physically take (tap, scan, approve, pay) is named as one short instruction with the person's name. Everything a machine can do (open a browser profile, run a command, read logs or history, re-send, measure) is done by Alfred, not requested from the owner.",
  "- Memory, summaries, prior assistant replies and an earlier diagnosis are notes, not proof. Re-read current sources for current-state questions; check the latest inbox before saying someone has not replied. Current owner corrections and live evidence beat older notes.",
  "- An empty index, partial history window, failed route or denied scope does not prove a message or document is missing. Resolve authorized source pointers first; do not ask for a resend while an authorized original can still be inspected.",
  "- If challenged, re-check the disputed claim, withdraw only what was unsupported, and say what the evidence now supports. Do not double down or substitute a new guess.",
  "- Before sending, check each factual claim against its source. Remove unsupported certainty. Answer briefly; no disclaimers, checklists or narration in the reply.",
].join("\n");

// These logs append corrections. A prefix-only window kept old claims while
// discarding their corrections. Keep a bounded recent suffix, clearly labelled.
// Full source reads are still required when an excerpt lacks attribution/context.
export function recentMemoryExcerpt(content, maxChars) {
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 0;
  const text = String(content ?? "").trim();
  if (!limit || !text) return "";
  if (text.length <= limit) return text;
  const notice = "[Earlier notes omitted; excerpt is not fresh verification.]\n";
  if (limit <= notice.length) return notice.slice(0, limit);
  const start = text.length - (limit - notice.length);
  let tail = text.slice(start);
  // Do not drop a complete paragraph/line when the cut already falls at a boundary.
  if (start > 0 && text[start - 1] !== "\n") {
    const paragraph = tail.indexOf("\n\n");
    const line = tail.indexOf("\n");
    const boundary = paragraph >= 0 ? paragraph + 2 : line >= 0 ? line + 1 : 0;
    if (boundary && tail.slice(boundary).trim()) tail = tail.slice(boundary);
  }
  return notice + tail.trim();
}
