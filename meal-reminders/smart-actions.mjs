// Smart reminder buttons: move the next reminder, mark it done, or rate it.
// Every change goes to the exact saved reminder through the native scheduler
// with a revision check. No timers, no delayed sends, no model.
import fs from 'node:fs';
import path from 'node:path';

export const HOLD_DAYS = [1, 3, 7, 14, 30];
const DAY = 86400000;
// A hold ends twelve hours before the same clock time N days out, so a reminder
// tapped just after it fired still fires on day N instead of day N+1.
const HOLD_SLACK = 12 * 3600000;

export function holdUntil(now, days) {
  const at = Math.floor((now + days * DAY - HOLD_SLACK) / 1000) * 1000;
  return new Date(at).toISOString().replace('.000Z', 'Z');
}
export function holdTrigger(iso) {
  return { script: `return {fire: Date.now() >= Date.parse("${iso}")};`, once: false };
}
export function smartButtons() {
  return { blocks: [
    { type: 'buttons', buttons: [
      { label: 'Snooze 30 min', value: 'rem-snooze:30' },
      { label: '3 days', value: 'rem-hold:3' },
      { label: '1 week', value: 'rem-hold:7' },
    ] },
    { type: 'buttons', buttons: [
      { label: 'Alfred, do it', value: 'rem-unblock:go', style: 'primary' },
      { label: 'Done', value: 'rem-done:stop', style: 'success' },
    ] },
    { type: 'buttons', buttons: [
      { label: 'Helpful', value: 'rem-up:vote' },
      { label: 'Not helpful', value: 'rem-down:vote' },
    ] },
  ] };
}
/** What Alfred is asked when someone taps "Alfred, do it". The reminder text is quoted as data. */
export function unblockRequest(text) {
  const quoted = String(text ?? '').replace(/^MEDIA:.*\n?/, '').replace(/\s+/g, ' ').trim().slice(0, 600);
  return `Alfred, this reminder keeps coming back without progress: "${quoted}". Take it off our plate. `
    + 'Work out what is actually blocking it, do every part you can do yourself right now with the tools and access you have, '
    + 'and reply here once: what you did, and the single thing you still need from a named person, if anything. '
    + 'Do not just repeat the reminder.';
}
const toKeyboard = presentation => presentation?.blocks?.map(block =>
  block.buttons.map(b => ({ text: b.label, callback_data: b.value, ...(b.style ? { style: b.style } : {}) })));

function identity(ctx) {
  const chat = String(ctx.callback.chatId);
  return { channel: 'telegram', accountId: ctx.accountId, to: chat,
    threadId: ctx.threadId ?? (chat.startsWith('-') ? 1 : undefined), messageId: String(ctx.callback.messageId) };
}
function stamp(at, zone) {
  return new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(at);
}

export function createSmartReminderActions(deps) {
  const { lookup, rpc, resolveBot, readRecord, renderRecord, formatDetails, now = Date.now, tapLog } = deps;
  const locks = new Map();

  function record(entry) {
    if (!tapLog) return;
    try {
      fs.mkdirSync(path.dirname(tapLog), { recursive: true, mode: 0o700 });
      fs.appendFileSync(tapLog, JSON.stringify(entry) + '\n', { mode: 0o600 });
    } catch { /* A full disk must never block the reminder change itself. */ }
  }
  function binding(ctx) {
    if (ctx.channel !== 'telegram' || ctx.auth?.isAuthorizedSender !== true) throw Error('This button requires an authorized sender.');
    const i = identity(ctx), bot = String(resolveBot(i.accountId) ?? '');
    if (!/^[1-9]\d*$/.test(bot)) throw Error('The saved reminder bot identity could not be verified.');
    const b = lookup({ ...i, botUserId: bot });
    if (!b || b.status !== 'bound' || !b.jobId || !Number.isSafeInteger(b.runStartedAt)) throw Error('This older card has no verified reminder link. Use the next reminder card.');
    if (String(b.botId ?? '') !== bot) throw Error('The saved reminder bot identity changed.');
    return b;
  }
  async function locked(jobId, work) {
    const previous = locks.get(jobId) ?? Promise.resolve(); let release;
    const held = new Promise(r => release = r); locks.set(jobId, held);
    await previous.catch(() => {});
    try { return await work(); } finally { release(); if (locks.get(jobId) === held) locks.delete(jobId); }
  }
  async function current(b) {
    const job = await rpc('cron.get', { id: b.jobId }), saved = readRecord(job);
    if (!saved) throw Error('The saved reminder could not be verified.');
    if (job.state?.runningAtMs || job.state?.queuedAtMs) throw Error('This reminder is currently running. Try the button again after it finishes.');
    if (job.state?.lastRunAtMs !== b.runStartedAt) throw Error('This is an older occurrence. Use the latest reminder card.');
    return { job, saved };
  }
  const who = ctx => String(ctx.senderId ?? ctx.callback?.senderId ?? ctx.auth?.senderId ?? '');
  const base = (ctx, b, action, extra = {}) => ({ at: now(), action, jobId: b.jobId, chatId: String(ctx.callback.chatId),
    messageId: String(ctx.callback.messageId), senderId: who(ctx), ...extra });

  return {
    /** Move the next reminder N days out. The reminder keeps its schedule and resumes after the hold. */
    async hold(ctx, days) {
      if (!HOLD_DAYS.includes(days)) throw Error('Unsupported reminder action.');
      const b = binding(ctx);
      return locked(b.jobId, async () => {
        const { job, saved } = await current(b);
        if (job.enabled !== true) throw Error('This reminder is stopped or on hold.');
        if (job.trigger?.once === true) throw Error('This reminder is a one-time delivery and cannot be moved from the card.');
        const iso = holdUntil(now(), days), trigger = holdTrigger(iso);
        let updateError;
        try { await rpc('cron.update', { id: job.id, expectedConfigRevision: job.configRevision, patch: { trigger } }); } catch (error) { updateError = error; }
        const verified = await rpc('cron.get', { id: job.id });
        if (verified.trigger?.script !== trigger.script) throw updateError ?? Error('The reminder change was not confirmed.');
        record(base(ctx, b, 'hold', { days, until: iso }));
        const zone = job.schedule?.tz ?? 'America/Costa_Rica';
        return { action: 'hold', until: iso, jobId: job.id, buttons: toKeyboard(saved.presentation),
          message: [renderRecord(saved), `Next reminder moved to after ${stamp(Date.parse(iso), zone)}.`, formatDetails(verified, { nowMs: now() })].filter(Boolean).join('\n\n') };
      });
    },
    /** Done stops the standing reminder. It stays saved and can be switched back on. */
    async done(ctx) {
      const b = binding(ctx);
      return locked(b.jobId, async () => {
        const { job, saved } = await current(b);
        if (job.enabled === true) {
          let updateError;
          try { await rpc('cron.update', { id: job.id, expectedConfigRevision: job.configRevision, patch: { enabled: false } }); } catch (error) { updateError = error; }
          const verified = await rpc('cron.get', { id: job.id });
          if (verified.enabled !== false) throw updateError ?? Error('The reminder change was not confirmed.');
          record(base(ctx, b, 'done'));
          return { action: 'done', jobId: job.id, message: [renderRecord(saved), 'Marked done. This reminder is stopped.', formatDetails(verified, { nowMs: now() })].filter(Boolean).join('\n\n') };
        }
        return { action: 'done', duplicate: true, jobId: job.id, message: [renderRecord(saved), 'Marked done. This reminder is stopped.', formatDetails(job, { nowMs: now() })].filter(Boolean).join('\n\n') };
      });
    },
    /** Hands the reminder to Alfred as a job to move forward, in the tapper's name and chat. */
    async unblock(ctx) {
      const b = binding(ctx);
      const job = await rpc('cron.get', { id: b.jobId }), saved = readRecord(job);
      if (!saved) throw Error('The saved reminder could not be verified.');
      record(base(ctx, b, 'unblock'));
      return { action: 'unblock', jobId: b.jobId, submitText: unblockRequest(renderRecord(saved)) };
    },
    /** Feedback changes nothing on the reminder. It is saved for the six-hour check. */
    async vote(ctx, vote) {
      if (!['up', 'down'].includes(vote)) throw Error('Unsupported reminder action.');
      const b = binding(ctx);
      record(base(ctx, b, vote));
      return { action: vote, jobId: b.jobId };
    },
    /** Called by the existing snooze path so every tap lands in the same log. */
    noteSnooze(ctx, jobId, minutes) { record({ at: now(), action: 'snooze', jobId, chatId: String(ctx.callback.chatId), messageId: String(ctx.callback.messageId), senderId: who(ctx), minutes }); },
  };
}
