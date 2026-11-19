// A reminder can be followed by a Telegram poll, so people answer with one tap and Alfred
// gets the missing fact (DRO 2026-11-19: "Why not use polls? Way more effective").
// The poll list is plain data kept outside the reminder: reminder id -> question and options.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Returns a clean poll or null. Telegram allows 2 to 12 options, 100 characters each, question up to 300. */
export function validPoll(value) {
  if (!value || typeof value !== 'object' || value.enabled === false) return null;
  const question = typeof value.question === 'string' ? value.question.trim() : '';
  const options = Array.isArray(value.options) ? value.options.filter(o => typeof o === 'string' && o.trim()).map(o => o.trim()) : [];
  if (!question || question.length > 300 || options.length < 2 || options.length > 12 || options.some(o => o.length > 100)) return null;
  return { question, options };
}
export function pollCommand(poll, { chatId, threadId }) {
  const args = ['message', 'poll', '--channel', 'telegram', '--target', String(chatId), '--poll-question', poll.question];
  for (const option of poll.options) args.push('--poll-option', option);
  // Named votes: Alfred has to know who answered to follow up with the right person.
  args.push('--poll-public', '--silent', '--json');
  if (threadId != null && String(threadId) !== '1' && /^[1-9]\d*$/.test(String(threadId))) args.push('--thread-id', String(threadId));
  return args;
}
function defaultSend(args) {
  return new Promise((resolve, reject) => execFile('openclaw', args, { timeout: 90000, maxBuffer: 1 << 20 },
    (error, stdout, stderr) => error ? reject(new Error(String(stderr || error.message).slice(0, 300))) : resolve(stdout)));
}

export function createReminderPolls({ file, tapLog, send = defaultSend, now = Date.now, log = () => {} }) {
  const recent = new Map(); // reminder id -> time of its last poll, so one occurrence never gets two
  const note = entry => { if (!tapLog) return; try { fs.mkdirSync(path.dirname(tapLog), { recursive: true, mode: 0o700 }); fs.appendFileSync(tapLog, JSON.stringify(entry) + '\n', { mode: 0o600 }); } catch {} };
  const read = () => { try { const all = JSON.parse(fs.readFileSync(file, 'utf8')); return all && typeof all === 'object' ? all : {}; } catch { return {}; } };
  return {
    pollFor(jobId) { return ID.test(String(jobId ?? '')) ? validPoll(read()[String(jobId).toLowerCase()]) : null; },
    /** Called when Telegram has accepted a reminder card. */
    async onAccepted({ jobId, chatId, threadId }) {
      const poll = this.pollFor(jobId);
      if (!poll || !/^-?\d+$/.test(String(chatId ?? ''))) return null;
      const last = recent.get(jobId);
      if (last && now() - last < 60000) return null;
      recent.set(jobId, now());
      try {
        await send(pollCommand(poll, { chatId, threadId }));
        note({ at: now(), action: 'poll_sent', jobId, chatId: String(chatId), question: poll.question });
        return { sent: true };
      } catch (error) {
        recent.delete(jobId);
        note({ at: now(), action: 'poll_failed', jobId, chatId: String(chatId), error: String(error?.message ?? error).slice(0, 200) });
        log('poll not sent for reminder ' + String(jobId).slice(0, 8) + ': ' + String(error?.message ?? error).slice(0, 160));
        return { sent: false };
      }
    },
  };
}
