// Only the scheduler-owned hook CONTEXT is accepted. Model-controlled content,
// metadata and a nearby scheduled run confer no automation authority.
export function normalizeCronDestination(channel, to, threadId) {
  const ch = String(channel ?? '').trim();
  let conv = String(to ?? '').trim();
  if (conv.startsWith(`${ch}:`)) conv = conv.slice(ch.length + 1);
  const match = /:topic:(\d+)$/.exec(conv);
  let thread = threadId == null || threadId === '' ? null : String(threadId);
  if (match) {
    if (thread !== null && thread !== match[1]) return null;
    thread = match[1];
    conv = conv.slice(0, match.index);
  }
  if (!ch || !conv || conv.includes(':')) return null;
  return { channel: ch, conv, threadId: thread };
}

export function validatedCronProvenance(event, ctx) {
  const p = ctx?.cronDelivery;
  if (!p || typeof p.agentId !== 'string' || !/^[a-z0-9_-]+$/i.test(p.agentId)) return null;
  let sessionKey, runId, jobId;
  if (p.kind === 'cron-direct-v1') {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p.jobId ?? '') || !Number.isSafeInteger(p.runStartedAt) || p.runStartedAt <= 0) return null;
    const m = /^agent:([^:]+):cron:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):run:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(p.runSessionKey ?? '');
    if (typeof p.runSessionKey !== 'string' || !p.runSessionKey.startsWith(`agent:${p.agentId}:`) || !p.sessionId || !p.deliveryIntentId) return null;
    if (m && (p.agentId !== m[1] || p.jobId !== m[2])) return null;
    if (!m && p.runSessionKey.includes(':cron:')) return null;
    // This context exists only inside the scheduler's live, revocable native
    // send scope. Do not reintroduce an elapsed-time cutoff through autoruns.
    sessionKey = m ? p.runSessionKey : `agent:${p.agentId}:cron:${p.jobId}`;
    runId = m ? m[3] : `${p.jobId}:${p.runStartedAt}`; jobId = p.jobId;
  } else if (p.kind === 'cron-completion-v1' || p.kind === 'cron-notification-v1') {
    // Command/script jobs have no model turn or agent_turn_prepare hook. Their
    // exact execution occurrence is carried directly by the scheduler instead.
    if (p.kind === 'cron-completion-v1' && !['command', 'script'].includes(p.payloadKind)) return null;
    if (p.kind === 'cron-notification-v1' && p.notificationKind !== 'failure-alert') return null;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p.jobId ?? '')) return null;
    if (typeof p.sourceSessionKey !== 'string' || !p.sourceSessionKey || !Number.isSafeInteger(p.runStartedAt) || p.runStartedAt <= 0 || p.executionId !== `cron:${p.jobId}:${p.runStartedAt}`) return null;
    sessionKey = `agent:${p.agentId}:cron:${p.jobId}`; runId = p.executionId; jobId = p.jobId;
  } else if (p.kind === 'heartbeat-direct-v1') {
    if (typeof p.runSessionKey !== 'string' || !p.runSessionKey.startsWith(`agent:${p.agentId}:`) || !Number.isSafeInteger(p.runStartedAt) || p.runStartedAt <= 0) return null;
    sessionKey = p.runSessionKey; runId = `heartbeat:${p.runStartedAt}`;
  } else return null;
  const actual = normalizeCronDestination(ctx.channelId, event.to ?? ctx.conversationId, event.threadId ?? event.metadata?.threadId);
  const expected = normalizeCronDestination(p.channel, p.to, p.threadId);
  if (!actual || !expected || JSON.stringify(actual) !== JSON.stringify(expected)) return null;
  if ((p.accountId ?? null) !== (ctx.accountId ?? null)) return null;
  return { ...actual, sessionKey, sourceSessionKey: p.runSessionKey ?? p.sourceSessionKey, runId, jobId, verifiedAutomation: true };
}
