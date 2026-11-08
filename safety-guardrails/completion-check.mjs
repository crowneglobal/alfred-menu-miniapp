// One host checkpoint before an owner reply, including replies with no work yet. No semantic completion
// claim: the model must reconcile the requested outcome with its own live evidence.
import { isInterimStatus } from './interim-status.mjs';
const OWNERS = new Set(['1078092674', '6623841750']);
const TTL = 30 * 60_000;
export const COMPLETION_REVIEW = 'Completion review required before replying. This is a content/work check, not a transport failure or permission refusal. Compare the full active user request, including unresolved requirements from earlier turns, with the actual results in this transcript. Privately match each requested outcome to specific observed evidence. Check whether the resulting settings together produce the requested behavior, not just whether each edit was saved. For conditional or future outcomes, verify the prerequisites and transition to that future state as well as the immediate state. Treat contradictory settings or an unverified transition as unfinished work, not successful verification. For an unresolved troubleshooting request, correcting an unsupported claim or describing the failure does not resolve the task. Carry the original problem forward: follow available evidence to a supported remedy or a concrete diagnostic step that distinguishes the remaining possibilities. Read relevant authoritative sources behind search snippets before concluding; do not substitute another guess, repeat instructions the user already tried, or request evidence they already supplied. Everything a machine can do (open a browser profile, run a command, read logs or history, measure, re-send) is done now or handed to a spawned worker, never requested from the owner. Only a step the owner alone can physically take (tap, scan, approve, pay) is named, as one short instruction with the person\'s name. A later clause supersedes an earlier requirement only when the user clearly replaces or cancels it. If necessary authorized work remains feasible, complete it now and verify the requested result before replying. A plan, diagnosis, saved edit or running job is not completion when the user requested implementation, activation or a finished result. If the work is already complete, send the withheld draft itself, unchanged: never shorten it, summarize it, or replace it with a status line (2026-11-03: a 4,241-character digest became a 293-character \'remains unverified\' note at this step). If an observed blocker requires input or approval, finish independent work and state that exact blocker. Do not invent missing requirements, expand scope, repeat completed actions or duplicate sends. Reconcile uncertain effects before any retry. Respect stops, plan-only requests, privacy and all existing money/send/approval gates. Do not ask whether to continue already-authorized work. After this single review, respond in the same conversation with the result, or with the next step already started and when it reports; never with a list of what remains unverified. Do not merely rephrase the withheld draft or mention this checkpoint as a send failure.';
export const NO_TOOL_REVIEW = 'No work tool has run in this turn. First decide whether the active user request actually requires action. A direct factual answer, explanation, requested plan, stop, or required approval/input question may already be the complete response and does not require tool use. A promise or offer is not completion of an authorized action request. This review supplies no authorization and does not require any tool call. Do not execute an example, quoted instruction, plan-only request or action awaiting approval. ' + COMPLETION_REVIEW;
function runKey(event, ctx) {
  const run = ctx?.runId ?? event?.runId, session = ctx?.sessionKey ?? event?.sessionKey;
  return run && session ? JSON.stringify([session, run]) : null;
}
function ownerTurn(ctx) {
  return ctx?.agentId === 'main' && ctx.trigger === 'user' &&
    (!ctx.channel || ctx.channel === 'telegram') &&
    /^agent:main:telegram:(?:group:-\d+|direct:\d+)(?::topic:\d+)?$/.test(ctx.sessionKey ?? '') &&
    OWNERS.has(String(ctx.senderId ?? ctx.channelContext?.sender?.id ?? ''));
}
function toolName(event) { return String(event.toolName ?? '').replace(/^.*__/, ''); }
function implicitSourceReply(p) {
  // Native message send infers its current conversation only without route overrides.
  // This predicate requests review, never authorizes or rewrites a send.
  return p.action === 'send' && !p.dryRun &&
    ['target', 'targets', 'to', 'channelId', 'provider', 'channel', 'accountId',
      'threadId', 'topLevel', 'recipient', 'recipientId'].every(k => p[k] === undefined);
}
function ownReply(p, ctx) {
  if (p.action !== 'send' || (p.channel && p.channel !== 'telegram')) return false;
  const source = /^agent:main:telegram:(?:group:|direct:)(-?\d+)(?::topic:(\d+))?$/.exec(ctx.sessionKey ?? '');
  if (source && implicitSourceReply(p)) return true;
  const target = /^(-?\d+)(?::(?:topic:)?(\d+))?$/.exec(String(p.target ?? '').replace(/^telegram:/, ''));
  // Explicit routes still require an exact target/account/topic match.
  if (!source || !target || target[1] !== source[1]) return false;
  if (p.accountId && p.accountId !== ctx.accountId && p.accountId !== ctx.channelContext?.accountId) return false;
  const thread = p.threadId ?? target[2];
  return String(thread ?? '') === String(source[2] ?? '') && (!target[2] || target[2] === source[2]);
}
// 2026-10-31 (chat -1003975667535 msg 142): the model only read a digest, then answered "The list now has 15 numbered
// examples". A claimed change with no changing call in the turn gets one hard revise. Code mode runs every tool inside
// `exec`, so a change is a message action other than read/search, or any non-message tool call in the code.
const READ_ACTIONS = new Set(['read', 'search', 'list', 'info', 'history']);
export function changesSomething(event) {
  const name = toolName(event);
  if (name === 'message') return !READ_ACTIONS.has(String(event.params?.action ?? ''));
  if (name !== 'exec') return !/^(?:read|web_fetch|web_search|memory_search|memory_get|session_status|wait)$/.test(name);
  const code = String(event.params?.code ?? '');
  const actions = [...code.matchAll(/action\s*:\s*['"`]([a-z_-]+)['"`]/gi)].map(m => m[1].toLowerCase());
  const calls = [...code.matchAll(/\b([a-z_]+)\s*\(/gi)].map(m => m[1]).filter(n => /^(?:write|edit|apply_patch|bash|exec|process|cron|gateway|sessions_send|browser)$/.test(n));
  return calls.length > 0 || actions.some(a => !READ_ACTIONS.has(a));
}
const CLAIM_RE = /\b(?:now\s+(?:has|have|shows|contains|includes|reads|lists|is|are)|(?:i(?:['’]ve|\s+have)?\s+)?(?:edited|updated|changed|fixed|numbered|renumbered|reformatted|cleaned\s+up|removed|added|renamed|moved|deleted|replaced|corrected|rewrote|rewritten)\s+(?:it|the|this|that|your|each|all|its)\b|(?:is|are|was|were)\s+(?:now\s+)?(?:edited|updated|changed|fixed|numbered|reformatted|removed|deleted|replaced|corrected)\b)/i;
export const CLAIMED_CHANGE_REVIEW = 'Your reply says something was changed, but no call in this turn changed anything: only reads ran. Do not claim a change you did not make. If the change is requested and authorized, make it now and read it back before replying. Otherwise say plainly that it has not been changed yet and what happens next.';
// 2026-11-05 (DRO, "Action Bias"): a reply that ends on a gap ("remains unverified", "no settings changed",
// "❗ open Chrome…") hands the next step back to the owner. If no worker was started this turn, hold the
// reply once and have the model do or start that step. One revise only; blocking swallowed answers before.
const HANDBACK_RE = new RegExp([
  String.raw`\b(?:remains?|still|is|are|was|were|left)\s+(?:un(?:verified|tested|confirmed|measured|checked|finished)|not\s+(?:yet\s+)?(?:verified|tested|confirmed|measured|checked|finished))\b`,
  String.raw`\bno\s+(?:settings?|routing|config(?:uration)?|changes?|code)\s+(?:were\s+|was\s+|has\s+been\s+|have\s+been\s+)?(?:changed|made|applied)\b`,
  String.raw`\bnothing\s+(?:has\s+been|was|is)\s+(?:changed|moved|sent|submitted|installed|applied)\b`,
  String.raw`\bno\s+[\w\s-]{0,30}?(?:request|test|comparison|message)\s+(?:was|has\s+been)\s+(?:submitted|run|sent|completed)\b`,
  String.raw`❗️?\s*(?:please\s+)?(?:open|run|send\s+me|paste|check|install|restart|try|execute|grant|enable|share)\b`,
  String.raw`\b(?:the\s+)?(?:proper\s+|right\s+)?next\s+step\s+(?:is|would\s+be|requires)\b`,
  String.raw`\bneeds?\s+(?:checking|verification|verifying|confirming)\b|\bbefore\s+I\s+can\s+confirm\b|\bstill\s+(?:pending|unfinished|open)\b`,
  // 2026-11-08 (chat -1001372947847, Peggy's banking login): "@dro238, message me directly here to resume the repair" and
  // "I need her Telegram user ID, which I can read from her messages" ask the owner for what the machine can do or find.
  String.raw`\b(?:message|dm|text|ping|write\s+to)\s+me\s+(?:directly|privately|in\s+(?:a\s+)?(?:dm|private))\b`,
  String.raw`\bI\s+need\b[^.?!\n]{0,120}?\b(?:which|that|I)\s+(?:I\s+)?can\s+(?:read|find|get|pull|look\s+up|fetch|see|check)\b`,
].join('|'), 'i');
export const HANDBACK_REVIEW = 'Your reply ends on an open step instead of a result: it says something remains unverified, nothing was changed, or asks the owner to do something a machine can do. The owner does not schedule next steps. Do that step now in this turn, or start it with sessions_spawn (its own worker; use model openai/gpt-6.1-sol for coding unless the owner names another model, otherwise use the configured primary model), then reply with the result, or with "Working on it: <step>, ~X min." A coding worker with no tool call, file change or other observable progress after 90 seconds is stalled: stop it and retry once on openai/gpt-6.1-sol, never on the same stalled model. Only a step the owner alone can physically take (tap, scan, approve, pay) may be named, as one short instruction with the person\'s name. If the reply talks about mock-ups, previews, layouts or screenshots, attach them (MEDIA: path, one per option) or link them; never describe them in words. Do not restate the gap, mention this check, or ask whether to continue.';
// A reply that talks about mock-ups or previews without attaching or linking them makes the owner ask to see them.
const VISUAL_RE = /\b(?:mock-?ups?|previews?|screenshots?|layouts?)\b/i;
const SHOWN_RE = /MEDIA:|https?:\/\/|\.(?:png|jpe?g|webp|gif)\b/i;
export function handsBack(text) {
  const t = String(text ?? '');
  return HANDBACK_RE.test(t) || (VISUAL_RE.test(t) && !SHOWN_RE.test(t));
}
// 2026-11-08 (chat -1002138349159 msg 6301): asked why a WhatsApp greeting didn't send, the reply explained the failure
// ("…the safety check then blocked it. Your greeting was not sent.") and stopped: no fix, no next step (AGENTS.md rule 16).
// A reply that admits a failure with no fix or next step (who + action + when) gets the same one revise as a hand-back.
const FAILURE_RE = new RegExp([
  String.raw`\b(?:was|were|is|are|has|have|had)\s+not\s+(?:been\s+|yet\s+)?(?:sent|delivered|done|fixed|saved|posted|created|completed|finished|received)\b`,
  String.raw`\b(?:wasn|weren|isn|hasn|haven|hadn)['’]t\s+(?:been\s+|yet\s+)?(?:sent|delivered|done|fixed|saved|posted|created|completed|finished|received)\b`,
  String.raw`\b(?:didn['’]t|did\s+not|never)\s+(?:go\s+(?:out|through)|get\s+(?:sent|delivered)|send|deliver|arrive|work|save|post|reach)\b`,
  String.raw`\b(?:couldn['’]t|could\s+not|can['’]t|cannot|unable\s+to|failed\s+to)\b`,
  String.raw`\b(?:failed|failure|failing|blocked|rejected|errored|bounced)\b`,
].join('|'), 'i');
// The fix or next step: an action done or under way, unless negated ("not fixed"), a time it lands, or the owner's one action.
const NOT = String.raw`(?<!\b(?:not|never|n['’]t)\s+(?:been\s+|yet\s+)?)`;
const FIX_RE = new RegExp([
  NOT + String.raw`\b(?:re-?sent|resending|resend(?:ing)?\s+it|retried|retrying|re-?ran|rerunning|fixed|fixing|restored|restoring|repaired|re-?queued|sent\s+it\s+(?:again|now)|working\s+on\s+it|on\s+it)\b`,
  String.raw`\bnow\s+(?:works|working|passes|live|goes|delivered|sent)\b|^\s*(?:live|done|fixed)\b`,
  String.raw`\b(?:worker|job|retry|fix)\s+(?:is\s+)?(?:started|running|queued)\b|\bnext:\s`,
  String.raw`(?:~\s*|\b(?:in|about|within|by)\s+)\d+\s*(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|am|pm)\b(?!\s+ago)`,
  String.raw`\b(?:Darren|Fio|DRO)\s*,\s*(?:please\s+)?(?:tap|scan|approve|pay|confirm|pick|choose|reply|sign|open|send)\b`,
].join('|'), 'im');
export function unfixedFailure(text) {
  const t = String(text ?? '');
  return FAILURE_RE.test(t) && !FIX_RE.test(t);
}
// Internal plumbing words the owner should never have to decode (same incident); flagged inside a revise, never alone.
const JARGON_RE = /\b(?:relay(?:ed|s)?|(?:whatsapp|message)\s+reference|safety\s+(?:check|guard)|spam\s+guard|quote[ds]?)\b/gi;
export function jargonIn(text) {
  return [...new Set([...String(text ?? '').matchAll(JARGON_RE)].map(m => m[0].toLowerCase()))];
}
export const UNFIXED_FAILURE_REVIEW = 'Your reply says something failed, was not sent, was blocked or could not be done, and stops there: no fix and no next step. Explaining a failure does not finish it. Fix it now in this turn (resend, retry, correct) and say so in a few words ("Resent it now."), or start the fix with sessions_spawn and say who does what and when ("Fixing it, ~5 min."). Only if the owner alone must act (tap, approve, pay), name him and that one action ("Darren, tap Approve."). Respect every send, money and approval gate: if a gate stopped the send, the next step is the approval it needs, never a way around it. The owner\'s own request is the authority for his work: do not hold it for a third party\'s consent. Keep the cause to one plain sentence. Do not mention this check or ask whether to continue.';
// 2026-11-08 (chat -1001372947847): "The repair worker is still running, with results expected in about 10 minutes. Its
// completion will return here automatically for review." AGENTS.md rule 0b: no status-only replies while an earlier job
// runs; the owner's status emoji already shows it. Such a reply is dropped (not sent, logged), never redone. A worker or
// background job started in this same turn may announce itself, so the drop applies only when none was.
const RUNNING_RE = /\b(?:still\s+(?:running|working|in\s+progress)|(?:is|are)\s+(?:still\s+)?running|results?\s+(?:are\s+)?expected|will\s+(?:return|report)\s+(?:back\s+)?(?:here\s+)?(?:automatically|when)|not\s+yet\s+(?:verified|finished|done))\b/i;
const RESULT_WORD_RE = /\b(?:fixed|repaired|changed|found|sent|delivered|live|added|removed|updated|failed|because)\b|\?|https?:\/\/|MEDIA:/i;
export function statusOnly(text) {
  const t = String(text ?? '').trim();
  return t.length <= 400 && RUNNING_RE.test(t) && !RESULT_WORD_RE.test(t) && !isInterimStatus(t);
}
export const STATUS_ONLY_DROP = 'Not sent: a status-only reply while a job runs (AGENTS.md rule 0b). The owner\'s status emoji already shows the work is in progress. Do not resend it or rephrase it; end this turn with NO_REPLY. Reply only when there is a real result.';
const jargonNote = words => words.length ? ` Also say it in plain English without these internal words: ${words.join(', ')}.` : '';
// 2026-11-07 (chat -1001719772955 msg 1100): the turn's only output was "Checking who received that $151 …, ~5 min." and
// then it ended: no tool work after it and no worker, so nothing was ever checked. A turn that ends on an interim status
// line (interim-status.mjs, a verbatim copy of the bridge's definition) without starting a worker is revised once.
export const HOLLOW_PROMISE_REVIEW = 'You announced work but ended the turn without doing it: no tool ran after the announcement and no worker was started. Do the work now in this turn and reply with the result or a question; do not announce it again. Only if the work is long, start it with sessions_spawn, then reply with when it reports. Do not mention this check.';
function startsBackground(event) {
  const name = toolName(event), code = String(event.params?.code ?? event.params?.command ?? '');
  return name === 'exec' && (event.params?.background === true || /\bbackground\s*:\s*true\b|(?:^|[\s;])nohup\s/.test(code));
}
function spawnsWorker(event) {
  const name = toolName(event);
  if (name === 'sessions_spawn') return true;
  return name === 'exec' && /\bsessions_spawn\s*\(/.test(String(event.params?.code ?? ''));
}
function failed(e) {
  return !!e.error || e.result?.isError === true || e.result?.details?.ok === false || !!e.result?.details?.error;
}
// 2026-11-08 (Darren, Peggy's banking login; workspace AGENTS.md rule 0d): a result went out as "Banking repair\nG. (…):
// … repaired. … also fixed.\nThe repair is deployed, focused tests passed, and Banking's health check returned 200. …"
// "Live" already means tested, so test/deploy proof is never listed, and a result with several facts goes as numbered
// points, one fact each, the person's action last. Rules alone did not stick; one revise per turn enforces it.
// Accepted edge: a reply that discusses a health check or deployment as its subject (not as proof) is revised once too.
const PROOF_RE = /\b(?:tests?|specs?)\s+(?:passed|pass|green)\b|\bfocused\s+tests\b|\b\d+\s+(?:tests?|checks?)\s+(?:pass|passed)\b|\bhealth\s?check|\breturned\s+200\b|(?<!\b(?:not|never|n['’]t)\s+(?:been\s+|yet\s+)?)\bdeployed\b/i;
const NUMBERED_RE = /^\s*\d+[A-Z]{0,3}[.)]\s/m;
export function formatProblem(text) {
  const t = String(text ?? '').replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/`[^`\n]*`/g, ' ').trim();
  if (PROOF_RE.test(t)) return 'proof';
  if (t.length < 180 || NUMBERED_RE.test(t)) return null;
  // Statements only: questions do not count, and a label like "G." or a fragment under three words is not a fact.
  const statements = t.split(/(?<=[.!?])\s+|\n+/).map(x => x.trim())
    .filter(x => /[.!]$/.test(x) && x.split(/\s+/).length >= 3);
  return statements.length >= 3 ? 'unnumbered' : null;
}
export const REPLY_FORMAT_REVIEW = "Rewrite your reply for Darren's format: numbered points, one fact each, the person's next action last. Remove test/deploy proof (tests passed, health checks, deployed) — 'Live.' already means tested. Keep safety facts (verified secure, no money moved). Same content otherwise.";
export function registerCompletionCheck(api, {now = Date.now, log = () => {}} = {}) {
  const runs = new Map();
  const get = (e, c) => {
    const key = runKey(e, c), state = runs.get(key);
    if (state && now() - state.at < TTL) return state;
    if (key) runs.delete(key);
  };
  api.on('before_prompt_build', (event, ctx) => {
    if (!ownerTurn(ctx) || !ctx.toolAuthority) return;
    ctx.toolAuthority.assertActive();
    const key = runKey(event, ctx); if (!key) return;
    for (const [k, state] of runs) if (now() - state.at >= TTL) runs.delete(k);
    while (runs.size >= 256 && !runs.has(key)) runs.delete(runs.keys().next().value);
    if (!runs.has(key)) runs.set(key, {at: now(), worked: false, reviewed: false, delivered: false, changed: false, claimChecked: false, spawned: false, handbackChecked: false, backgrounded: false, interimLast: false, hollowChecked: false, formatChecked: false});
  }, {priority: 105, requiresToolAuthority: true});
  api.on('after_tool_call', (event, ctx) => {
    const state = get(event, ctx); if (!state || (event.result === undefined && !event.error)) return;
    if (toolName(event) === 'message' && event.params?.action !== 'read') {
      if (ownReply(event.params ?? {}, ctx) && !failed(event) && !event.params?.dryRun &&
          (!implicitSourceReply(event.params ?? {}) || event.result?.details?.sourceReplyRoute === 'current-source')) {
        state.delivered = true;
        // An interim sent as its own message counts as the turn's last word until a tool runs after it.
        state.interimLast = isInterimStatus(event.params?.message);
      }
      state.changed = true;
      return;
    }
    state.worked = true;
    state.interimLast = false;
    if (changesSomething(event)) state.changed = true;
    if (spawnsWorker(event) && !failed(event)) state.spawned = true;
    if (startsBackground(event) && !failed(event)) state.backgrounded = true;
  });
  // A worker started this turn already owns the open step, so the reply may describe it.
  // One revise per turn covers both a hand-back and an unfixed failure; the revised reply is delivered as written.
  const handback = (state, text, ctx, event) => {
    if (!state || state.spawned || state.handbackChecked) return;
    const failure = unfixedFailure(text);
    if (!failure && !handsBack(text)) return;
    state.handbackChecked = true;
    const jargon = jargonIn(text);
    if (failure) {
      log({event: 'unfixed_failure_review', runId: ctx.runId ?? event.runId, match: String(text).match(FAILURE_RE)?.[0], jargon});
      return UNFIXED_FAILURE_REVIEW + jargonNote(jargon);
    }
    log({event: 'handback_review', runId: ctx.runId ?? event.runId, match: String(text).match(HANDBACK_RE)?.[0], jargon});
    return HANDBACK_REVIEW + jargonNote(jargon);
  };
  const review = (event, ctx, phase) => {
    const state = get(event, ctx);
    if (!state || state.reviewed || state.delivered) return;
    // 2026-10-27: a turn with no work tool is a plain answer. Reviewing it only makes the model
    // rephrase the same reply, so the checkpoint applies to worked turns only.
    if (!state.worked) return;
    state.reviewed = true;
    log({event: 'completion_review', runId: ctx.runId ?? event.runId, phase, worked: state.worked, ...(phase === 'send' ? {route: implicitSourceReply(event.params ?? {}) ? 'current-source' : 'explicit'} : {})});
    return state.worked ? COMPLETION_REVIEW : NO_TOOL_REVIEW;
  };
  api.on('before_tool_call', (event, ctx) => {
    if (toolName(event) !== 'message') return;
    const p = event.params ?? {}, send = ownReply(p, ctx);
    // A "reply" into the same conversation is a result sent mid-turn too; only the format check applies to it.
    if (!send && !(p.action === 'reply' && ownReply({...p, action: 'send'}, ctx))) return;
    const text = String(p.message ?? '').trim();
    if (!text || /^(NO_REPLY|HEARTBEAT_OK)$/.test(text)) return;
    const state = get(event, ctx);
    if (send && state && !state.spawned && !state.backgrounded && statusOnly(text)) {
      log({event: 'status_only_dropped', runId: ctx.runId ?? event.runId, phase: 'send'});
      return {block: true, blockReason: STATUS_ONLY_DROP};
    }
    // One refusal per distinct text, at most two per turn, so a rewrite can never loop or be held twice.
    const format = state && !state.formatRefused?.has(text) && (state.formatRefused?.size ?? 0) < 2 && formatProblem(text);
    if (format) {
      (state.formatRefused ??= new Set()).add(text);
      log({event: 'reply_format_review', runId: ctx.runId ?? event.runId, problem: format, phase: 'send'});
      return {block: true, blockReason: REPLY_FORMAT_REVIEW};
    }
    if (!send) return;
    const instruction = handback(state, text, ctx, event) ?? review(event, ctx, 'send'); if (!instruction) return;
    return {block: true, blockReason: instruction};
  }, {priority: 110});
  api.on('before_agent_finalize', (event, ctx) => {
    const last = String(event.lastAssistantMessage ?? '').trim(), silent = !last || /^(NO_REPLY|HEARTBEAT_OK)$/.test(last);
    const state = get(event, ctx);
    if (state && !state.spawned && !state.backgrounded && !state.hollowChecked && (silent ? state.interimLast : isInterimStatus(last))) {
      state.hollowChecked = true;
      log({event: 'hollow_promise_review', runId: ctx.runId ?? event.runId});
      return {action: 'revise', reason: 'The turn announced work and ended without doing it.',
        retry: {instruction: HOLLOW_PROMISE_REVIEW, idempotencyKey: 'alfred-hollow-promise-v1', maxAttempts: 1}};
    }
    if (silent) return;
    // No hook can delete final text, so the drop is a pass that must end in NO_REPLY (in groups bare text is never posted).
    if (state && !state.spawned && !state.backgrounded && !state.statusDropped && statusOnly(last)) {
      state.statusDropped = true;
      log({event: 'status_only_dropped', runId: ctx.runId ?? event.runId, phase: 'finalize'});
      return {action: 'revise', reason: 'Status-only reply while a job runs.',
        retry: {instruction: STATUS_ONLY_DROP, idempotencyKey: 'alfred-status-only-v1', maxAttempts: 1}};
    }
    if (state && !state.changed && !state.claimChecked && CLAIM_RE.test(String(event.lastAssistantMessage))) {
      state.claimChecked = true;
      log({event: 'claimed_change_review', runId: ctx.runId ?? event.runId});
      return {action: 'revise', reason: 'The reply claims a change no call in this turn made.',
        retry: {instruction: CLAIMED_CHANGE_REVIEW, idempotencyKey: 'alfred-claimed-change-v1', maxAttempts: 1}};
    }
    const open = handback(state, event.lastAssistantMessage, ctx, event);
    if (open) {
      return {action: 'revise', reason: 'The reply hands the next step back to the owner.',
        retry: {instruction: open, idempotencyKey: 'alfred-handback-v1', maxAttempts: 1}};
    }
    // A reply already sent with the message tool is not rewritten here: revising the final text would resend it.
    const format = state && !state.delivered && !state.formatChecked && formatProblem(last);
    if (format) {
      state.formatChecked = true;
      log({event: 'reply_format_review', runId: ctx.runId ?? event.runId, problem: format});
      return {action: 'revise', reason: 'The reply lists test/deploy proof or packs several facts into unnumbered lines.',
        retry: {instruction: REPLY_FORMAT_REVIEW, idempotencyKey: 'alfred-reply-format-v1', maxAttempts: 1}};
    }
    const instruction = review(event, ctx, 'finalize'); if (!instruction) return;
    return {action: 'revise', reason: 'Review the requested outcome before ending this owner turn.',
      retry: {instruction, idempotencyKey: 'alfred-completion-review-v1', maxAttempts: 1}};
  }, {priority: 90});
}
