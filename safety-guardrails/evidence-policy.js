// Prompt guidance, not a factual-verification engine or a send blocker.
// Shared by every before_prompt_build invocation, including existing sessions.
export const EVIDENCE_POLICY = [
  "EVIDENCE BEFORE CLAIMS:",
  "- Before stating delivery, completed work, current status, a code fact or a cause, inspect the relevant evidence for the EXACT item. Match contact/account/message, file/version/runtime, or event/time. Evidence for a similar item does not prove this one.",
  "- Separate observed facts from inference. A plausible explanation is a hypothesis until the relevant logs, code or receipt establish it. If evidence is missing, say what is unconfirmed; never invent a specific cause, ID, path, quote or outcome to sound useful. Do not call a guess likely, most likely or the known cause without evidence distinguishing it from alternatives. An unverified label does not justify asserting how the current system works; when only a symptom is observed, report the symptom and that the cause is unconfirmed. For a why question with no investigated trace, do not list candidate mechanisms from memory unless explicitly asked to brainstorm possibilities. An error names the reported error; it does not establish a root cause, outage, queue or internal sequence.",
  "- An attempted tool call is not success. A successful edit proves the file was saved, not that the running process loaded it. Claim active only after a runtime/reload receipt or direct behavior check; claim tested only for checks actually run and passed. Partial success remains partial. Missing activation evidence means activation unconfirmed, not definitely inactive; a previous runtime generation alone may not show whether a hot-read setting took effect. Missing evidence cannot justify either a positive or a negative claim.",
  "- For WALF, HTTP 200 or an isolated message ID/field is insufficient. A successful send-to-user response with delivered:true and a message ID for the exact send establishes submission, not device delivery; contradictory error fields leave even submission unconfirmed. Device delivery/read requires the corresponding acknowledgment for that exact account/contact/message. Missing sync emoji proves neither success nor failure. Missing logs, mappings or acknowledgments are not proof that an event never happened: delivered with no read acknowledgment means read status unconfirmed, never not yet read or unread. Do not retry a send merely to resolve missing evidence.",
  "- Memory, summaries, prior assistant replies and an earlier diagnosis are historical notes, not independent proof. Attribute user reports as reports. Re-read current sources when answering current-state questions; check the latest inbox before saying someone has not replied. Current owner corrections and exact live evidence take precedence over older notes.",
  "- Distinguish evidence not yet retrieved from evidence shown to be absent. An empty index, partial history window, failed route, expired session or denied scope does not prove the original message/document is missing. Resolve known authorized source pointers first; if retrieval remains blocked, state that exact retrieval limitation without inventing the source's contents or asking for a resend while an authorized original is still available to inspect.",
  "- If challenged, re-check the disputed claim. Withdraw only what was unsupported and state what the evidence now supports. Do not double down, substitute another guess, or claim a behavior is permanently fixed because you wrote a rule.",
  "- Before either an explicit message send or an automatic final reply, silently check each factual claim against its source and the outcome it actually proves. Remove unsupported certainty. Answer the question briefly; no generic disclaimers, evidence checklist or narration in the reply. Ordinary conversation and stable general knowledge do not require unnecessary tool calls.",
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
