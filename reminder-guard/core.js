// Reminder guard (item 40, 2026-10-27). The rule lives on the action, not in a conversation: a
// model turn may change or delete a reminder only from the chat that reminder posts to. On 10-27
// the Tesla 3pm reminder was deleted from Alfred's main session after the Tesla chat was refused.
export const GUARDED = new Set(['remove', 'update', 'disable', 'enable']);
const TOOLS = new Set(['automations', 'cron']);

export function chatOf(value) {
  const m = /(-?\d{5,})(?::(?:topic:)?(\d+))?/.exec(String(value ?? '').replace(/^telegram:(?:group:)?/, ''));
  return m ? { chat: m[1], topic: m[2] ?? null } : null;
}

export function turnChat(sessionKey) {
  const m = /:telegram:(?:group|direct):(-?\d+)(?::topic:(\d+))?$/.exec(String(sessionKey ?? ''));
  return m ? { chat: m[1], topic: m[2] ?? null } : null;
}

/** Decide one tool call. `lookup(jobId)` returns the stored job or null. */
export function decide(event, ctx, lookup) {
  const tool = String(event?.toolName ?? '').toLowerCase().replace(/^.*__/, '');
  const p = event?.params ?? {};
  const action = String(p.action ?? '');
  if (!TOOLS.has(tool) || !GUARDED.has(action)) return { allow: true };
  const jobId = String(p.jobId ?? p.id ?? '');
  const job = jobId ? lookup(jobId) : null;
  if (!job) return { allow: true, unknown: true };
  const target = chatOf(job.delivery?.to);
  if (!target) return { allow: true, unowned: true, job };
  const here = turnChat(ctx?.sessionKey);
  const same = here && here.chat === target.chat && (target.topic == null || here.topic == null || here.topic === target.topic);
  if (same) return { allow: true, job };
  return { allow: false, job, reason: `Reminder "${job.name}" posts to another chat (${target.chat}${target.topic ? ' topic ' + target.topic : ''}). It can only be changed or deleted from that chat, or by a person on the Automations page.` };
}
