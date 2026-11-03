// One host checkpoint before an owner reply, including replies with no work yet. No semantic completion
// claim: the model must reconcile the requested outcome with its own live evidence.
const OWNERS = new Set(['1078092674', '6623841750']);
const TTL = 30 * 60_000;
export const COMPLETION_REVIEW = 'Completion review required before replying. This is a content/work check, not a transport failure or permission refusal. Compare the full active user request, including unresolved requirements from earlier turns, with the actual results in this transcript. Privately match each requested outcome to specific observed evidence. Check whether the resulting settings together produce the requested behavior, not just whether each edit was saved. For conditional or future outcomes, verify the prerequisites and transition to that future state as well as the immediate state. Treat contradictory settings or an unverified transition as unfinished work, not successful verification. For an unresolved troubleshooting request, correcting an unsupported claim or describing the failure does not resolve the task. Carry the original problem forward: follow available evidence to a supported remedy or a concrete diagnostic step that distinguishes the remaining possibilities. Read relevant authoritative sources behind search snippets before concluding; do not substitute another guess, repeat instructions the user already tried, or request evidence they already supplied. If user-side access or input is genuinely required, state what remains unknown and ask only for the specific observation needed next. A later clause supersedes an earlier requirement only when the user clearly replaces or cancels it. If necessary authorized work remains feasible, complete it now and verify the requested result before replying. A plan, diagnosis, saved edit or running job is not completion when the user requested implementation, activation or a finished result. If the work is already complete, reply concisely with the evidence. If an observed blocker requires input or approval, finish independent work and state that exact blocker. Do not invent missing requirements, expand scope, repeat completed actions or duplicate sends. Reconcile uncertain effects before any retry. Respect stops, plan-only requests, privacy and all existing money/send/approval gates. Do not ask whether to continue already-authorized work. After this single review, respond in the same conversation with the outcome of the continued work or its precise remaining blocker. Do not merely rephrase the withheld draft or mention this checkpoint as a send failure.';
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
function failed(e) {
  return !!e.error || e.result?.isError === true || e.result?.details?.ok === false || !!e.result?.details?.error;
}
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
    if (!runs.has(key)) runs.set(key, {at: now(), worked: false, reviewed: false, delivered: false, changed: false, claimChecked: false});
  }, {priority: 105, requiresToolAuthority: true});
  api.on('after_tool_call', (event, ctx) => {
    const state = get(event, ctx); if (!state || (event.result === undefined && !event.error)) return;
    if (toolName(event) === 'message' && event.params?.action !== 'read') {
      if (ownReply(event.params ?? {}, ctx) && !failed(event) && !event.params?.dryRun &&
          (!implicitSourceReply(event.params ?? {}) || event.result?.details?.sourceReplyRoute === 'current-source')) state.delivered = true;
      state.changed = true;
      return;
    }
    state.worked = true;
    if (changesSomething(event)) state.changed = true;
  });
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
    if (toolName(event) !== 'message' || !ownReply(event.params ?? {}, ctx)) return;
    const text = String(event.params?.message ?? '').trim();
    if (!text || /^(NO_REPLY|HEARTBEAT_OK)$/.test(text)) return;
    const instruction = review(event, ctx, 'send'); if (!instruction) return;
    return {block: true, blockReason: instruction};
  }, {priority: 110});
  api.on('before_agent_finalize', (event, ctx) => {
    if (!String(event.lastAssistantMessage ?? '').trim() || /^(NO_REPLY|HEARTBEAT_OK)$/.test(String(event.lastAssistantMessage).trim())) return;
    const state = get(event, ctx);
    if (state && !state.changed && !state.claimChecked && CLAIM_RE.test(String(event.lastAssistantMessage))) {
      state.claimChecked = true;
      log({event: 'claimed_change_review', runId: ctx.runId ?? event.runId});
      return {action: 'revise', reason: 'The reply claims a change no call in this turn made.',
        retry: {instruction: CLAIMED_CHANGE_REVIEW, idempotencyKey: 'alfred-claimed-change-v1', maxAttempts: 1}};
    }
    const instruction = review(event, ctx, 'finalize'); if (!instruction) return;
    return {action: 'revise', reason: 'Review the requested outcome before ending this owner turn.',
      retry: {instruction, idempotencyKey: 'alfred-completion-review-v1', maxAttempts: 1}};
  }, {priority: 90});
}
