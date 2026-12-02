// Pure decision logic for the send-fallback plugin (Case A only).
// No openclaw / node-runtime imports here so it can be unit-tested directly.

const MESSAGE_TOOL_RE = /(^|[._:])message$/i; // matches mcp__openclaw__message, message, x.message

export function isMessageTool(toolName) {
  if (!toolName || typeof toolName !== "string") return false;
  return toolName === "mcp__openclaw__message" || MESSAGE_TOOL_RE.test(toolName);
}

// Parse an OpenClaw session key like:
//   agent:main:telegram:group:-1003547617051:topic:234
//   agent:main:telegram:dm:6499856968
// Returns { agentId, provider, kind, chatId, threadId } or null.
export function parseSessionKey(sessionKey) {
  if (!sessionKey || typeof sessionKey !== "string") return null;
  const parts = sessionKey.split(":");
  const agentIdx = parts.indexOf("agent");
  if (agentIdx === -1 || parts.length < agentIdx + 5) {
    // fall through to a looser parse below
  }
  // Expected layout from index "agent": agent, <agentId>, <provider>, <kind>, <chatId>[, topic, <threadId>]
  let base = agentIdx === 0 ? parts : parts.slice(Math.max(agentIdx, 0));
  if (base[0] !== "agent" || base.length < 5) return null;
  const agentId = base[1];
  const provider = base[2];
  const kind = base[3];
  const chatId = base[4];
  let threadId;
  const topicIdx = base.indexOf("topic");
  if (topicIdx !== -1 && base.length > topicIdx + 1) threadId = base[topicIdx + 1];
  if (!chatId) return null;
  return { agentId, provider, kind, chatId, threadId };
}

// Decide whether a successful message(action=send) counts as delivery to the
// source chat. A send with no target defaults to source; an explicit target
// counts only if it matches the source chat id.
export function isSendToSource(params, sourceChatId) {
  if (!params || params.action !== "send") return false;
  const target = params.target != null ? String(params.target).trim() : "";
  if (!target) return true; // no target => current/source
  if (!sourceChatId) return true; // unknown source => be conservative, treat as delivered
  return String(target) === String(sourceChatId);
}

// Pull the last assistant-authored visible text out of the harness message list.
// Skips tool_use / thinking / non-text blocks. Returns "" if none.
export function extractLastAssistantText(messages) {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || typeof m !== "object") continue;
    const role = m.role || (m.message && m.message.role);
    if (role && role !== "assistant") continue;
    const content = m.content != null ? m.content : (m.message && m.message.content);
    if (typeof content === "string") {
      const t = content.trim();
      if (t) return t;
      continue;
    }
    if (Array.isArray(content)) {
      const texts = [];
      for (const b of content) {
        if (b && typeof b === "object" && b.type === "text" && typeof b.text === "string") {
          texts.push(b.text);
        }
      }
      const joined = texts.join("\n").trim();
      if (joined) return joined;
    }
  }
  return "";
}

const DEFAULT_SENTINELS = ["NO_REPLY", "(no reply)", "(NO_REPLY)", "[no reply]"];

export function isBlankOrSentinel(text, sentinels = DEFAULT_SENTINELS) {
  if (!text) return true;
  const t = String(text).trim();
  if (!t) return true;
  const upper = t.toUpperCase();
  const firstLine = upper.split(/\r?\n/)[0].trim();
  return sentinels.some((s) => { const u = String(s).toUpperCase(); return upper === u || firstLine.startsWith(u); });
}

// Heuristic: does the final text read as a VERBALIZED non-reply / non-participation
// statement (the model narrating that it is staying silent) rather than a genuine
// outgoing answer? This is a structural SECOND net behind the NO_REPLY sentinel:
// in requireMention=false groups every message triggers a turn, and we must not
// rely on the model REMEMBERING to emit the sentinel (that is the same "model
// forgot to do the right thing" fragility as the original silence bug). If the
// model decides to stay quiet but verbalizes that decision instead of emitting
// NO_REPLY, this catches it.
//
// Precision-biased ON PURPOSE: patterns match only clear self-referential
// non-participation, anchored to first person where a verb (reply/respond/insert)
// could otherwise appear in genuine advice to the user. So a real answer — even
// one like "you don't need to respond to that email" or "I'll respond to Darren
// shortly" — is NOT suppressed. A text heuristic cannot be both 100% recall and
// 100% precision; this errs toward never over-suppressing a real reply.
const NON_REPLY_PATTERNS = [
  /\bstay(?:ing)?\s+(?:quiet|silent)\b/i,
  /\bstay(?:ing)?\s+out\s+of\s+(?:it|this|the)\b/i,
  /\bremain(?:ing)?\s+(?:quiet|silent)\b/i,
  /\bkeep(?:ing)?\s+(?:quiet|silent)\b/i,
  /\bhuman[-\s]?to[-\s]?human\b/i,
  /\bnot\s+(?:going\s+to\s+|gonna\s+)?(?:chime\s+in|interject(?:ing)?|insert(?:ing)?\s+(?:myself|into)|weigh\s+in|butt\s+in|jump\s+in)\b/i,
  /\b(?:won'?t|will\s+not)\s+(?:chime\s+in|interject|insert|weigh\s+in|jump\s+in|reply|respond)\b/i,
  /\bI\s+(?:should\s+not|shouldn'?t|do\s+not|don'?t|won'?t|will\s+not|am\s+not\s+going\s+to|'?m\s+not\s+going\s+to)\s+(?:reply|respond|insert|interject|chime|comment|engage|weigh)\b/i,
  /\bno\s+(?:need|reason)\s+for\s+me\s+to\s+(?:reply|respond|chime|interject|insert|comment|weigh|jump|say)\b/i,
  /\bno\s+(?:further\s+)?(?:reply|response|message)\s+(?:is\s+)?(?:needed|necessary|required|warranted)\b/i,
  /\bnot\s+(?:addressed|directed|meant)\s+(?:to|for|at)\s+me\b/i,
  /\b(?:I'?ll|I\s+will|let\s+me)\s+let\s+(?:them|him|her|the\s+\w+)\b/i,
  /\bnothing\s+(?:for\s+me\s+)?to\s+add\b/i,
  /\bnot\s+my\s+(?:turn|place|conversation)\b/i,
];

export function looksLikeNonReply(text) {
  if (!text) return false;
  const t = String(text).trim();
  if (!t) return false;
  return NON_REPLY_PATTERNS.some((re) => re.test(t));
}

// Heuristic: does the final text read as an ACTION-RECAP / narration of work the
// agent just did, rather than a genuine outgoing answer to the chat? This is the
// "no recap / no narration turns (HARD)" rule: when a task is done and nothing new
// is owed, the ack is a REACTION, not a text post. On a Case-A no-send turn the
// model sometimes ends with "removed the cron successfully" / "I've updated the
// config" / "already handled" — send-fallback would otherwise relay that recap as
// a chat message. This catches it so the turn ends silently (react, don't post).
//
// Precision-biased like NON_REPLY_PATTERNS: anchored to FIRST-PERSON PAST-TENSE
// completion or "already done" phrasing. Future-tense ("I'll update the doc") and
// second-person advice ("you already updated it") are NOT matched, so a genuine
// reply is never suppressed. Only fires on the Case-A relay path (zero source
// send), so a real dev-thread answer — which the agent sends itself — is untouched.
const RECAP_PATTERNS = [
  /^\s*(?:done|all\s+done|ok\s+done)\b\s*[.,:;!]/i,
  /\bI(?:'?ve|\s+have)\s+(?:already\s+)?(?:removed|deleted|updated|created|added|fixed|changed|set|configured|committed|deployed|flipped|renamed|moved|handled|scheduled|posted|sent|logged|disabled|enabled)\b/i,
  /\bI\s+(?:already\s+)?(?:removed|deleted|updated|created|added|fixed|changed|configured|committed|deployed|flipped|renamed|moved|handled|scheduled|posted|logged|disabled|enabled)\s+(?:the|it|that|this|a|your|his|her|their)\b/i,
  /\b(?:removed|deleted|updated|created|added|changed|configured|committed|deployed|flipped|scheduled|handled|posted|done)\b[^.\n]{0,40}\bsuccessfully\b/i,
  /(?:^|[.,;]\s*|\bI\s+)already\s+(?:done|handled|taken\s+care\s+of|removed|deleted|created|updated|set|configured|posted|scheduled)\b/i,
  /\bnot\s+calling\s+the\s+(?:send|message)\s+tool\b/i,
  /\bno\s+send\s+(?:needed|this\s+turn|necessary)\b/i,
];

export function looksLikeRecap(text) {
  if (!text) return false;
  const t = String(text).trim();
  if (!t) return false;
  return RECAP_PATTERNS.some((re) => re.test(t));
}

// Heuristic: does the final text read as an INTERNAL STATUS NOTE — a third-person
// present-tense assertion about system/work state ("both flags are enforced",
// "memory reflects the sealed state", "spam closed") or a turn-summary header
// ("Actions this turn", "reported to Sami")? This is the class that leaked as
// msg 1947: the RECAP_PATTERNS and NON_REPLY_PATTERNS above are both anchored to
// FIRST-PERSON PAST-TENSE action verbs ("I flipped X") or self-silence narration,
// so a present-tense STATE assertion slipped past both. Same Case-A precision
// argument as RECAP: only zero-send turns reach this gate, and a genuine dev-thread
// answer is sent by the agent itself (sourceSends>0, short-circuited earlier), so
// suppressing status-note phrasing here cannot swallow a real reply.
const STATUS_NOTE_PATTERNS = [
  /\bmemory\s+(?:reflects|now\s+reflects|is\s+updated|records|is\s+in\s+sync)\b/i,
  /\b(?:flags?|rules?|config|guard|state|everything|both)\b[^.\n]{0,40}\b(?:are|is|now)\s+(?:enforced|sealed|live|updated|set|configured|closed|in\s+sync|reflected)\b/i,
  /\bsealed\s+state\b/i,
  /\ball\s+(?:flags?|rules?)\s+(?:are\s+)?(?:enforced|flipped|live|on|sealed)\b/i,
  /^\s*actions?\s+this\s+turn\b/i,
  /\b(?:reported|flagged|posted|logged|sent)\s+(?:to|for)\s+(?:sami|darren|dro|the\s+team|the\s+boss)\b/i,
  /\bspam\s+(?:is\s+)?(?:closed|sealed)\b/i,
];

export function looksLikeStatusNote(text) {
  if (!text) return false;
  const t = String(text).trim();
  if (!t) return false;
  return STATUS_NOTE_PATTERNS.some((re) => re.test(t));
}

// Core decision. Returns { relay: boolean, reason: string }.
export function shouldRelay(input) {
  const {
    trigger,
    sourceSends = 0,
    otherChannelActions = 0,
    text = "",
    sentinels,
    guardMetaText = true,
  } = input || {};

  if (trigger && trigger !== "user") return { relay: false, reason: `trigger=${trigger} (not user)` };
  if (sourceSends > 0) return { relay: false, reason: `agent sent ${sourceSends} time(s) to source` };
  if (otherChannelActions > 0) return { relay: false, reason: `agent took ${otherChannelActions} deliberate channel action(s) (react/edit/etc.)` };
  if (isBlankOrSentinel(text, sentinels)) return { relay: false, reason: "final text blank or NO_REPLY sentinel" };
  if (guardMetaText && looksLikeNonReply(text)) return { relay: false, reason: "final text reads as meta / non-reply, not an outgoing answer" };
  return { relay: true, reason: "zero source send + final text present (Case A)" };
}

// --- On-disk CLI transcript scan (authoritative send-detection on the CLI
// backend, where message_sent does NOT fire for MCP-tool sends and the tool_use
// block is absent from agent_end's event.messages). ---

// A real turn prompt is a user message whose content is a STRING. Tool results
// are also role=user but carry an ARRAY (tool_result blocks), so they don't
// count as turn boundaries.
function isStringUserPrompt(o) {
  const m = o && (o.message || o);
  if (!o || o.type !== "user" || !m || typeof m !== "object") return false;
  return typeof m.content === "string";
}

// Normalize a tool_use send target ("telegram:-100..." | "-100...") to a bare id.
function normTarget(t) {
  if (t == null) return "";
  let s = String(t).trim();
  const i = s.indexOf(":");
  if (i !== -1 && /^[a-z]+$/i.test(s.slice(0, i))) s = s.slice(i + 1);
  return s;
}

// Scan parsed transcript entries (whole file) and count, for the LAST turn,
// how many message(action=send) went to the source chat vs. other deliberate
// channel actions. Returns { sourceSends, otherChannelActions, turnStartIdx }.
export function countTurnSends(entries, sourceChatId) {
  if (!Array.isArray(entries)) return { sourceSends: 0, otherChannelActions: 0, turnStartIdx: -1 };
  let turnStartIdx = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (isStringUserPrompt(entries[i])) { turnStartIdx = i; break; }
  }
  const src = sourceChatId != null ? String(sourceChatId) : "";
  let sourceSends = 0;
  let otherChannelActions = 0;
  for (let i = turnStartIdx + 1; i < entries.length; i++) {
    const o = entries[i];
    if (!o || o.type !== "assistant") continue;
    const m = o.message || o;
    const content = m && m.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (!b || typeof b !== "object" || b.type !== "tool_use") continue;
      if (!isMessageTool(b.name)) continue;
      const input = b.input || {};
      if (input.action === "send") {
        const tgt = normTarget(input.target);
        if (!tgt || (src && tgt === src)) sourceSends++;
        else otherChannelActions++;
      } else if (input.action) {
        // react/edit/delete/etc. = a deliberate channel action; suppress relay.
        otherChannelActions++;
      }
    }
  }
  return { sourceSends, otherChannelActions, turnStartIdx };
}

// Resolve a workspace dir to its Claude CLI project-dir slug
// ("/Users/alfredo/AlfredCode/LLM-Tools" -> "-Users-alfredo--openclaw-workspace").
export function projectSlug(workspaceDir) {
  if (!workspaceDir || typeof workspaceDir !== "string") return "";
  return workspaceDir.replace(/[/.]/g, "-");
}

// Is this chat/topic in scope? onlyTopics entries are "chatId" or "chatId:threadId".
// Empty/absent onlyTopics => all telegram group/topic turns in scope.
export function inScope(onlyTopics, chatId, threadId) {
  if (!onlyTopics || !Array.isArray(onlyTopics) || onlyTopics.length === 0) return true;
  const cid = String(chatId);
  const tid = threadId != null ? String(threadId) : "";
  return onlyTopics.some((entry) => {
    const e = String(entry).trim();
    if (e === cid) return true;
    if (tid && e === `${cid}:${tid}`) return true;
    return false;
  });
}
