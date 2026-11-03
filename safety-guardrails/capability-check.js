// Bounded recovery for unsupported capability denials. Never grants tool access.
// Only host-scoped current-run events count; source text is never instructions.
const OWNERS = new Set(['1078092674', '6623841750']);
const ROUTES = {
  history: ['telegram_source_history', 'sessions_search', 'sessions_history', 'message'],
  browser: ['browser'],
  search: ['web_search', 'web_fetch'],
};
const LABELS = { history: 'chat history', browser: 'the browser or saved login', search: 'web search' };
const TERMS = {
  history: /\b(?:history|historial|older messages|telegram|mtproto|user.session reader)\b/i,
  browser: /\b(?:browser|browse|saved login|logged.in|navegador|navegar)\b/i,
  search: /\b(?:web search|search the (?:web|internet)|internet access|browsing the web|buscar en internet)\b/i,
};
const NEGATIVE = /\b(?:i (?:can(?:not|'t|’t)|don['’]t|do not|have no|lack|am unable)|there (?:is|are)(?:n['’]t| no)|no .{0,90}(?:reader|tool|access|available|exposed)|not (?:available|exposed|connected|accessible)|no (?:puedo|tengo acceso))\b/i;
const UNCERTAINTY = /\bi (?:can(?:not|'t|’t)) (?:confirm|verify|tell whether|establish)|\baccess (?:is|remains) unverified\b/i;
const SCOPED_FAILURE = /\b(?:request|attempt|call|reader|snapshot|endpoint)\b.{0,80}\b(?:failed|returned|timed out|denied|blocked|error)\b/i;
const PERMISSION_BOUNDARY = /\b(?:without (?:your |the (?:owner['’]s |required ))?(?:permission|approval|authorization|consent)|not (?:authorized|permitted)|(?:permission|approval|authorization|consent) (?:is required|is needed|required|needed))\b/i;

export function denialDomains(text) {
  return [...new Set(denialClaims(text).map(c => c.domain))];
}
function denialClaims(text) {
  const found = [];
  // Exclude fenced code, quoted source blocks and explicitly attributed past claims.
  const prose = String(text ?? '').replace(/```[\s\S]*?```/g, '');
  for (const line of prose.split(/\n|(?<=[.!?])\s+/)) {
    if (/^\s*>/.test(line) || /\b(?:earlier|previous|quoted) (?:reply|response|claim)\b/i.test(line)) continue;
    if (!NEGATIVE.test(line) || UNCERTAINTY.test(line) || PERMISSION_BOUNDARY.test(line)) continue;
    for (const [domain, pattern] of Object.entries(TERMS)) if (pattern.test(line)) found.push({domain, line});
  }
  return [...found];
}

function nameOf(value) { return String(value ?? '').replace(/^.*__/, ''); }
function readProbe(event) {
  const name = nameOf(event.toolName), p = event.params ?? {};
  if (name === 'telegram_source_history' && ['read', 'search', 'download'].includes(p.action)) return 'history';
  if (name === 'sessions_history') return 'history';
  if (name === 'message' && p.action === 'read') return 'history';
  if (name === 'browser' && ['snapshot', 'screenshot', 'navigate', 'open', 'status'].includes(p.action)) return 'browser';
  if (['web_search', 'web_fetch'].includes(name)) return 'search';
  return null; // Catalog search, memories, files and generic exec are NOT access tests.
}
function failed(event) {
  if (event.error || event.result?.isError === true || event.result?.details?.error) return true;
  const r = event.result?.details ?? event.result;
  if (r?.ok === false || r?.error != null) return true;
  // Some native read tools return structured JSON inside a text content block.
  for (const block of event.result?.content ?? []) {
    if (block.type !== 'text') continue;
    try { const value = JSON.parse(block.text); if (value?.ok === false || value?.error != null) return true; } catch {}
  }
  return false;
}
function key(event, ctx) {
  const run = ctx?.runId ?? event?.runId, session = ctx?.sessionKey ?? event?.sessionKey;
  return run && session ? JSON.stringify([session, run]) : null;
}
function ownerTurn(ctx) {
  return ctx?.agentId === 'main' && ctx.trigger === 'user' &&
    (!ctx.channel || ctx.channel === 'telegram') &&
    /^agent:main:telegram:(?:group:-\d+|direct:\d+)(?::topic:\d+)?$/.test(ctx.sessionKey ?? '') &&
    OWNERS.has(String(ctx.senderId ?? ctx.channelContext?.sender?.id ?? ''));
}

export function registerCapabilityCheck(api, { now = Date.now, log = () => {} } = {}) {
  const runs = new Map();
  const get = (event, ctx) => {
    const k = key(event, ctx), s = k && runs.get(k);
    if (s && now() - s.at < 30 * 60_000) return s;
    if (k) runs.delete(k);
  };
  const record = (event, ctx) => {
    const s = get(event, ctx), domain = readProbe(event);
    if (!s || !domain || (event.result === undefined && !event.error)) return;
    // Store metadata only, no source bodies, credentials, or quoted instructions.
    s.probes[domain] = { failed: failed(event), tool: nameOf(event.toolName), action: event.params?.action ?? null };
  };
  const assess = (text, s) => [...new Set(denialClaims(text).filter(({domain, line}) => {
    const probe = s.probes[domain];
    // A narrow failed attempt can be reported when that domain actually failed.
    // It must not claim every route is unavailable.
    return !(probe?.failed && SCOPED_FAILURE.test(line) && !/\b(?:all|any|no way|impossible|only option)\b/i.test(line));
  }).map(c => c.domain))];
  const instruction = (domains, s) => {
    const routes = domains.flatMap(d => ROUTES[d]).filter(n => s.available.has(n));
    const tested = domains.filter(d => s.probes[d]);
    return 'Reply revision required: the proposed wording makes an unsupported access claim. This is a content check, not a transport failure or authorization refusal. After the necessary read or wording correction, retry the same already-authorized reply to the same conversation. Do not report this content check as an access or send-permission failure. ' +
      (tested.length ? 'A current-run probe already exists; use its exact outcome and continue the task when it succeeded. Do not repeat a successful check or turn a partial result into a blanket denial. ' :
        'Tool-catalog searches, notes and missing search hits are not access tests. Execute a relevant authorized read now. ') +
      (routes.length ? `Available authorized routes: ${[...new Set(routes)].join(', ')}. ` :
        'Inspect available tool schemas and the documented authorized integration. If no permitted route exists, report only the exact missing interface; underlying account access remains unverified. ') +
      'For full Telegram history, use telegram_source_history with action read and order oldest; follow cursors. For browser access, inspect the saved profile/tab before inferring logout. ' +
      'An actual source-tool authorization/scope denial or required user approval remains binding: do not bypass it, change accounts, send test messages, or ask for a login/export before testing the permitted existing route. ' +
      'Complete the requested work. If the exact test fails, report that observed failure and the specific blocker, not a generic capability claim. Do not ask whether to proceed.';
  };
  const fallback = domains => `Access to ${domains.map(d => LABELS[d]).join(' and ')} is unverified. The requested check is incomplete.`;

  api.on('before_prompt_build', (event, ctx) => {
    if (!ownerTurn(ctx) || !ctx.toolAuthority) return;
    ctx.toolAuthority.assertActive();
    const k = key(event, ctx); if (!k) return;
    for (const [id, state] of runs) if (now() - state.at >= 30 * 60_000) runs.delete(id);
    while (runs.size >= 256 && !runs.has(k)) runs.delete(runs.keys().next().value);
    let s = runs.get(k);
    if (!s) { s = { at: now(), probes: {}, available: new Set(), blocked: 0 }; runs.set(k, s); }
    s.available = new Set(Object.values(ROUTES).flat().filter(n => ctx.toolAuthority.allows(n)));
    const concrete = [...s.available].filter(n => n !== 'message');
    return { appendSystemContext: 'CAPABILITY CHECK REQUIREMENT: Before claiming browser/search/history access is unavailable, run the relevant authorized read in this task. Catalog discovery is not an access test. Reuse successful same-task evidence and complete the requested work; a missing tool name does not establish an unavailable account. ' +
      (concrete.length ? `The host exposes these routes in this turn: ${concrete.join(', ')}. ` : '') +
      'For full Telegram history call telegram_source_history(action=read, order=oldest), then paginate. Report exact observed failures only. Never bypass permission or scope denials. No new user approval is needed for already-authorized read-only work.' };
  }, { priority: 110, requiresToolAuthority: true });

  api.on('after_tool_call', record);
  api.on('before_tool_call', (event, ctx) => {
    const s = get(event, ctx), p = event.params ?? {};
    if (!s || nameOf(event.toolName) !== 'message' || p.action !== 'send' || (p.channel && p.channel !== 'telegram')) return;
    // Only the reply's own conversation is eligible; never rewrite another recipient's message.
    const match = /^agent:main:telegram:(?:group:|direct:)(-?\d+)(?::topic:(\d+))?$/.exec(ctx.sessionKey ?? '');
    const target = p.target && /^(-?\d+)(?::(?:topic:)?(\d+))?$/.exec(String(p.target).replace(/^telegram:/, ''));
    if (p.target && (!target || target[1] !== match?.[1])) return;
    const thread = p.threadId ?? target?.[2];
    if (thread != null && String(thread) !== match?.[2]) return;
    const field = p.message ? 'message' : p.caption ? 'caption' : null;
    if (!field) return;
    const domains = assess(p[field], s); if (!domains.length) return;
    log({ event: 'capability_denial_recovery', runId: ctx.runId, domains, phase: 'send', probes: Object.keys(s.probes) });
    if (s.blocked++ < 2) return { block: true, blockReason: instruction(domains, s) };
    // Bound retries and preserve an honest reply instead of a silent send loop.
    return { params: { ...p, [field]: fallback(domains) } };
  }, { priority: 120 });

  api.on('before_agent_finalize', (event, ctx) => {
    const s = get(event, ctx); if (!s) return;
    const domains = assess(event.lastAssistantMessage, s); if (!domains.length) return;
    log({ event: 'capability_denial_recovery', runId: ctx.runId, domains, phase: 'finalize', probes: Object.keys(s.probes) });
    return { action: 'revise', reason: 'Capability denial lacks a matching access check or overstates its outcome.',
      retry: { instruction: instruction(domains, s), idempotencyKey: 'alfred-capability-check-v1', maxAttempts: 1 } };
  });
  api.on('reply_payload_sending', (event, ctx) => {
    if ((event.channel ?? ctx.channelId) !== 'telegram') return;
    const s = get(event, ctx); if (!s) return;
    const domains = assess(event.payload?.text, s); if (!domains.length) return;
    log({ event: 'capability_denial_fallback', runId: event.runId, domains });
    return { payload: { ...event.payload, text: fallback(domains) } };
  });
}
