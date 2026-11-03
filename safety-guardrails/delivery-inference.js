// Narrow pre-delivery correction for an invalid inference expressed in the reply
// itself. This is not a receipt lookup, an evidence ledger or a general fact checker.
const UNKNOWN = "Submission and delivery are unconfirmed";
const MARKER_UNKNOWN = "Delivery is unconfirmed";

function maskQuoted(text) {
  const blank = s => s.replace(/[^\n]/g, " ");
  return text.replace(/```[\s\S]*?```/g, blank)
    .replace(/^\s*>.*$/gm, blank)
    .replace(/`[^`\n]*`/g, blank)
    .replace(/"[^"\n]*"|“[^”\n]*”/g, blank)
    .replace(/(?:^|[\s(:])'[^'\n]+'(?=$|[\s.,;:!?])/g, blank)
    .replace(/\*\*/g, "  ");
}

const CLAIM = [
  "(?:the |this )?message\\s+(?:was not|wasn['’]t|has not been|hasn['’]t been)\\s+(?:sent|delivered)",
  "(?:(?:the |this )?message|it)\\s+(?:did not|didn['’]t)\\s+(?:send|go out|reach (?:the )?(?:vendor|guest|recipient))",
  "(?:(?:the |this )?message|it)\\s+never\\s+(?:went out|got (?:sent|delivered)|reached (?:the )?(?:vendor|guest|recipient))",
  "it\\s+(?:was not|wasn['’]t)\\s+(?:sent|delivered)",
  "nothing\\s+(?:was\\s+)?sent(?!\\s+(?:by this|for this denied))",
  "(?:the )?(?:vendor|guest|recipient)\\s+(?:never received|did not (?:receive|get)|didn['’]t (?:receive|get))\\s+(?:it|the message|this message)",
].join("|");

function ambiguousSendReport(text, assertions) {
  const t = text.replace(/[`"'*]/g, "");
  const falseFlag = /\bdelivered\s*[:=]\s*false\b/i.test(t);
  const noId = /\b(?:messageId|message_id)\s*[:=]\s*(?:null|none|undefined)\b/i.test(t);
  const errorField = /\berror\s*[:=]/i.test(t);
  const sendScope = /\b(?:WALF|WhatsApp|send(?:ing)?|message)\b/i.test(assertions);
  const sendError = /\bsession unavailable\b|\b(?:send|request)\s+(?:failed|timed out)\b|\btimeout\b/i.test(assertions);
  // An explicitly reported endpoint error may be quoted. Quotes protect the
  // assertion itself, but cannot justify a separate absolute delivery claim.
  const reportedError = /\b(?:endpoint|API|WALF|WhatsApp|send|request)\s+(?:said|returned|reported)\s+["“'`]?(?:session unavailable|timeout|request timed out)\b/i.test(text);
  return (falseFlag && (noId || errorField)) || (sendScope && (sendError || reportedError));
}

function explicitNoAttempt(text) {
  // Such a statement supplies a DIFFERENT basis from error/emoji absence. We do
  // not verify it here, but must not erase it or contradict a legitimate denial.
  // Multiple/prior attempts cannot be collapsed into this draft's denial.
  if (/\b(?:previous|prior|earlier|another)\s+(?:send|attempt|message)\b/i.test(text)) return false;
  return /\battempted\s*[:=]\s*false\b/i.test(text.replace(/[`"']/g, ""))
    || /\bdenied\b[^.\n]{0,60}\bbefore\b[^.\n]{0,35}\b(?:transport|send|WALF)\b/i.test(text)
    || /\b(?:no|zero|0)\s+(?:external\s+)?(?:transport|WALF|send)\s+calls?\b/i.test(text);
}

function correctParagraph(paragraph) {
  const assertions = maskQuoted(paragraph);
  // Result fields may be rendered as inline code. Consider attempted:false
  // consistently with the ambiguous delivered:false fields below.
  if (explicitNoAttempt(paragraph)) return { text: paragraph };
  // A separate stated basis needs evidence checking, beyond this narrow guard.
  // Do not contradict or erase it merely because an error is also mentioned.
  if (/\b(?:he|she|they|(?:the )?(?:vendor|guest|recipient))\s+(?:explicitly )?(?:confirmed|verified|reported)\b|\b(?:receipt|acknowledg(?:e)?ment|transport log)\s+(?:confirms?|proves?|shows?)\b/i.test(assertions)) return { text: paragraph };
  const error = ambiguousSendReport(paragraph, assertions);
  const marker = /\b(?:no|missing|without|absent)\s+(?:a |the )?(?:sync|delivery)\s+(?:emoji|icon|marker)\b/i.test(assertions);
  if (!error && !marker) return { text: paragraph };
  const re = new RegExp("(^\\s*|[.!?;]\\s+|\\n+|\\b(?:so|therefore|thus)[,:]?\\s+)(" + CLAIM + ")\\b", "gi");
  const replacements = [];
  for (const match of assertions.matchAll(re)) {
    const start = match.index + match[1].length;
    const end = start + match[2].length;
    const rest = assertions.slice(end);
    const stop = rest.search(/[.!?](?=\s|$)|\n/);
    const sentenceTail = stop < 0 ? rest : rest.slice(0, stop + 1);
    if (/\?\s*$/.test(sentenceTail)
      || /\b(?:which I (?:retract|withdraw)|(?:was|is) my (?:earlier|previous) (?:claim|hypothesis)|not (?:proven|confirmed|established)|unconfirmed|uncertain)\b/i.test(sentenceTail)) continue;
    replacements.push({ start, end, text: error ? UNKNOWN : MARKER_UNKNOWN });
  }
  if (!replacements.length) return { text: paragraph };
  // A bare "No." before the ambiguous evidence would retain the very inference
  // being corrected. Remove only that token, preserving every other sentence.
  const no = paragraph.match(/^\s*No[.!]\s*/i);
  if (no) {
    const prefix = paragraph.slice(no[0].length, replacements[0].start).trim();
    const evidenceOnly = /^(?:HTTP\b|WALF\b|WhatsApp\b|API\b|(?:The )?(?:endpoint|send|request)\b|The (?:WALF|WhatsApp|API)\b|Missing\b|There is no\b)/i.test(prefix)
      && !/[.!?]\s+\S/.test(prefix);
    if (!prefix || evidenceOnly) replacements.push({ start: 0, end: no[0].length, text: "" });
  }
  let text = paragraph;
  for (const r of replacements.sort((a, b) => b.start - a.start)) text = text.slice(0, r.start) + r.text + text.slice(r.end);
  return { text, reason: error ? "ambiguous_send_non_delivery_inference" : "missing_marker_non_delivery_inference" };
}

export function normalizeDeliveryInference(value) {
  const text = typeof value === "string" ? value : "";
  if (!text || /^\s*\[guest-draft:(?:whatsapp|fsc|ssc)\]/i.test(text)) return { text, changed: false, reasons: [] };
  const reasons = [];
  const corrected = text.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~)/g).map(chunk => {
    if (chunk.startsWith("```") || chunk.startsWith("~~~")) return chunk;
    return chunk.split(/(\n\s*\n)/).map(paragraph => {
      const result = correctParagraph(paragraph);
      if (result.reason) reasons.push(result.reason);
      return result.text;
    }).join("");
  }).join("");
  return { text: corrected, changed: corrected !== text, reasons: [...new Set(reasons)] };
}
