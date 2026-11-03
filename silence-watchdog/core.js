// Silence watchdog (F4, 2026-10-27). An owner message addressed to Alfred in a group must get a
// visible outcome: an Alfred post in that chat, or this watchdog saying it has none yet.
// Item 43 (2026-10-28): a real silence becomes one self-diagnosing #Bug ticket per chat, opened by
// the coding bridge. Further silences in that chat stay quiet until it is done.
// 400A (DRO 2026-11-01, BHC msgs 6007/6010): the watchdog posts nothing itself. The bug ticket is keyed
// to the unanswered comment, so the bridge's bug stream card replies to that comment, and the watchdog's
// report is the stream's first entry: one message instead of two. The plain alert remains only as the
// fallback when the bridge cannot open the ticket.
export const OWNERS = new Set(['1078092674', '6623841750']);
export const FIRST_CHECK_MS = 120_000;
export const SECOND_CHECK_MS = 600_000;
const callSign = /(?:^|[^\p{L}\p{N}_])(?:@?alfred(?:4bot)?|cc|cld|codex)(?=$|[^\p{L}\p{N}_])/iu;

const GROUP_KEY = /^agent:[^:]+:telegram:group:(-\d+)(?::topic:(\d+))?$/;

/** Owner message addressed to Alfred in a group, from the host reply_dispatch event; else null. */
export function admit(event, ctx) {
  const n = event?.ctx;
  if (!n || event.isTailDispatch === true || n.InternalTurnSource !== undefined) return null;
  const key = GROUP_KEY.exec(ctx?.sessionKey ?? event.sessionKey ?? n.SessionKey ?? '');
  const sender = String(n.SenderId ?? '');
  const messageId = String(n.MessageSidFull ?? n.MessageSid ?? '');
  if (!key || !OWNERS.has(sender) || !/^\d+$/.test(messageId)) return null;
  const text = [n.BodyForCommands, n.RawBody, n.Body].find(v => typeof v === 'string') ?? '';
  const addressed = n.WasMentioned === true || (Array.isArray(n.ImplicitMentionKinds) && n.ImplicitMentionKinds.length > 0) || callSign.test(text);
  if (!addressed) return null;
  return { chatId: key[1], topicId: key[2] ?? null, messageId, senderId: sender, sessionKey: ctx?.sessionKey ?? event.sessionKey };
}

export function chatOf(to) {
  const m = /(-?\d{5,})/.exec(String(to ?? ''));
  return m ? m[1] : null;
}

export const link = p => `https://t.me/c/${String(p.chatId).replace(/^-100/, '')}/${p.topicId ? `${p.topicId}/` : ''}${p.messageId}`;

// Coding-bridge ticket notices ("Ticket #88A Starting now", parked notices) are not answers: the
// ticket's real answer arrives later as an edit. Their outcome is read from the bridge ledger.
export const TICKET_NOTICE = /Ticket #\d+[A-Z]{1,2}\b|^(?:Starting now|Next in Queue|\d+(?:st|nd|rd|th) in Queue)\b|I have not started this request/m;
const TICKET_DONE = new Set(['completed']);
const TICKET_WORKING = new Set(['queued', 'running']);
const TICKET_CLOSED = new Set(['completed', 'aborted', 'cancelled', 'error', 'failed']);
export const TICKET_MAX_WAIT_MS = 3_600_000;
// A bug ticket that never shows up in the ledger stops blocking new alerts after this long.
export const BUG_TICKET_GRACE_MS = 600_000;

/** Plain-language cause for a stuck ticket, from the bridge ledger (owner: "tell us the reason"). */
export function ticketReason(t) {
  const err = String(t.error ?? '');
  if (TICKET_WORKING.has(t.state)) return 'still running after more than an hour. It may be stuck.';
  if (t.state === 'deferred') {
    const by = (t.deferral?.blockedBy ?? []).length;
    return `parked, never started: the coding queue was blocked by ${by ? 'a crashed ticket' : 'unfinished work'}. It will start once that is cleared.`;
  }
  if (/stream closed/i.test(err)) return t.resultText
    ? 'the work finished, but the answer could not be posted onto this ticket message (delivery failed). The answer is saved.'
    : 'its progress message stopped updating (delivery failed) before the work finished.';
  if (/usage limit|session limit/i.test(err)) return `stopped: Claude usage limit reached (${err.replace(/^.*?(resets[^)]*\)?).*$/i, '$1') || 'see Claude'}).`;
  if (/did not confirm/i.test(err)) return 'Claude stopped without giving a result (most often a usage limit). Nothing was changed.';
  return `stopped: ${err.slice(0, 160) || 'no reason recorded'}.`;
}

const ago = ms => ms < 90_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`;

/** Why a still-running Alfred turn has produced nothing for 10 minutes, from the run's own tool steps. */
export function workingReason(run, at) {
  if (!run) return 'Alfred stopped working on it without posting anything.';
  const steps = run.tools ? `${run.tools} tool step${run.tools === 1 ? '' : 's'}` : 'no tool steps';
  const last = run.lastTool ? `, last was ${run.lastTool} ${ago(at - run.lastToolAt)} ago` : ' (likely stuck waiting on the model)';
  return `Alfred has been working for ${ago(at - run.startedAt)} with ${steps}${last}.`;
}

/** The ticket text the bridge runs: diagnose only, owner-visible evidence, no changes. */
export function diagnosisRequest(p, finding, at) {
  return `cc Watchdog #Bug (diagnose only, change nothing): an owner message got no visible Alfred reply: ${link(p)}. ` +
    `Watchdog finding: ${finding} Find the real cause: read the gateway log around ${new Date(p.at).toISOString()} to ${new Date(at).toISOString()} ` +
    `for session ${p.sessionKey}, the outbound-spam-guard decisions for this chat, the coding-bridge ledger and the session transcript. ` +
    `Answer in plain words: the cause with its evidence (log lines or links), then the fix you propose. ` +
    `Do not edit code or config, do not restart anything, and do not answer the original message.`;
}

export function createWatchdog({ send, updateTicket = null, openBug = null, now = Date.now, setTimer = setTimeout, log = () => {}, ticketFor = () => null }) {
  const pending = new Map();
  const runs = new Map();
  const bugs = new Map();
  const notices = new Map();
  const key = p => `${p.chatId}:${p.messageId}`;

  // One open watchdog ticket per chat: later silences there are logged, not alerted again.
  function bugOpen(chatId) {
    const bug = bugs.get(chatId);
    if (!bug) return false;
    const t = ticketFor({ chatId, messageId: bug.messageId, at: bug.at });
    if (t ? !TICKET_CLOSED.has(t.state) : now() - bug.at < BUG_TICKET_GRACE_MS) return true;
    bugs.delete(chatId);
    return false;
  }

  // `report` is the owner-facing finding; it becomes the first entry of the bug stream on the unanswered comment (400A).
  async function escalate(p, report, finding, event) {
    if (bugOpen(p.chatId)) { log('suppressed_open_bug', p, event); return; }
    if (openBug) {
      bugs.set(p.chatId, { messageId: p.messageId, at: now() });
      try {
        await openBug({ sessionKey: p.sessionKey, messageId: p.messageId, senderId: p.senderId, text: diagnosisRequest(p, finding, now()), report });
        log(event, p, finding); log('bug_opened', p);
        return;
      } catch (e) { bugs.delete(p.chatId); log('bug_open_failed', p, e?.message ?? e); }
    }
    // Fallback (bridge absent or refused): the report itself, replying to the unanswered comment.
    await send(p, report);
    log(event, p, finding);
  }
  const fail = p => e => log('alert_failed', p, e?.message ?? e);

  function check(p, stage) {
    if (!pending.has(key(p))) return;
    const ticket = ticketFor(p);
    if (ticket) {
      // A not-started ticket already carries the bridge's plain reason on its own message.
      if (ticket.notStarted) { pending.delete(key(p)); return; }
      // A confirmed final edit is the requested visible outcome; no extra reply is required.
      if (TICKET_DONE.has(ticket.state)) { pending.delete(key(p)); return; }
      if (TICKET_WORKING.has(ticket.state) && now() - p.at < TICKET_MAX_WAIT_MS) { setTimer(() => check(p, stage), FIRST_CHECK_MS); return; }
      pending.delete(key(p));
      const finding = `ticket #${ticket.reference ?? '?'} ${ticketReason(ticket)}`;
      // Existing ticket owns its timeout/error visibility. Never create a second alert or bug ticket.
      if (updateTicket) Promise.resolve(updateTicket({ taskId: ticket.id, sessionKey: p.sessionKey, text: ticketReason(ticket) })).catch(fail(p));
      else log('ticket_update_unavailable', p, finding);
      return;
    }
    const run = runs.get(p.sessionKey);
    if (stage === 1) {
      if (run) {
        // The "still working" note is posted once per chat per 10 minutes, not once per message.
        if (now() - (notices.get(p.chatId) ?? -Infinity) >= SECOND_CHECK_MS && !bugOpen(p.chatId)) {
          notices.set(p.chatId, now());
          send(p, '⏳ Still working on this. No reply yet after 2 minutes.').catch(fail(p));
        }
        log('alert', p, 'working');
        setTimer(() => check(p, 2), SECOND_CHECK_MS - FIRST_CHECK_MS);
        return;
      }
      pending.delete(key(p));
      const finding = 'no reply after 2 minutes and no Alfred run was active for this chat (the message was dropped or blocked before or after the run).';
      escalate(p, '⚠️ No reply to this after 2 minutes, and Alfred is not working on it. Send it again, or reply here with "Alfred retry".', finding, 'alert').catch(fail(p));
      return;
    }
    pending.delete(key(p));
    const reason = workingReason(run, now());
    escalate(p, `⚠️ Still no reply after 10 minutes. ${reason}`, `no reply after 10 minutes. ${reason}`, 'alert_10m').catch(fail(p));
  }

  return {
    pending,
    onDispatch(event, ctx) {
      const p = admit(event, ctx);
      if (!p || pending.has(key(p))) return;
      p.at = now();
      pending.set(key(p), p);
      setTimer(() => check(p, 1), FIRST_CHECK_MS);
    },
    // Only a confirmed Alfred send counts as a visible outcome (a blocked or failed send does not).
    // message_sent carries no topic, so its session key decides the topic when present.
    onSent(event, ctx) {
      const content = String(event?.content ?? '');
      // 4a (2026-10-30): the plain failure lines replacing core's ⚠️ notices are not answers either.
      if (event?.success !== true || TICKET_NOTICE.test(content) || /^(?:⚠️|⏳) /u.test(content) || /^Your message was received, but /u.test(content)) return;
      const chat = chatOf(event?.to ?? ctx?.conversationId);
      if (!chat) return;
      const session = event?.sessionKey ?? ctx?.sessionKey;
      for (const [k, p] of pending) {
        if (p.chatId !== chat || (session && GROUP_KEY.test(session) && session !== p.sessionKey)) continue;
        pending.delete(k);
      }
    },
    onAgentStart(ctx) {
      const s = ctx?.sessionKey; if (!s) return;
      const run = runs.get(s);
      if (run) run.count++; else runs.set(s, { count: 1, startedAt: now(), tools: 0, lastTool: null, lastToolAt: 0 });
    },
    onTool(event, ctx) {
      const run = runs.get(ctx?.sessionKey); if (!run) return;
      run.tools++; run.lastTool = String(event?.toolName ?? 'a tool'); run.lastToolAt = now();
    },
    onAgentEnd(ctx) {
      const s = ctx?.sessionKey; const run = runs.get(s); if (!run) return;
      if (--run.count <= 0) runs.delete(s);
    },
  };
}
