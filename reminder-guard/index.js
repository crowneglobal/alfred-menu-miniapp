import { appendFileSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { DatabaseSync } from 'node:sqlite';
import { decide } from './core.js';

const LOG = join(import.meta.dirname, 'reminder-receipts.jsonl');
const DB = join(homedir(), 'AlfredCode/Alfred-System', 'state', 'openclaw.sqlite');
const log = obj => { try { appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), ...obj }) + '\n'); } catch {} };

function lookup(jobId) {
  let db;
  try {
    db = new DatabaseSync(DB, { readOnly: true });
    const row = db.prepare('SELECT job_json FROM cron_jobs WHERE job_id = ? LIMIT 1').get(jobId);
    return row ? JSON.parse(row.job_json) : null;
  } catch { return null; } finally { try { db?.close(); } catch {} }
}

export function register(api) {
  const pending = new Map();
  api.on('before_tool_call', (event, ctx) => {
    try {
      const d = decide(event, ctx, lookup);
      if (!d.job) return undefined;
      const base = { jobId: d.job.id, name: d.job.name, action: event.params?.action, session: ctx?.sessionKey ?? null, requester: ctx?.requesterSenderId ?? null };
      if (!d.allow) { log({ event: 'blocked', ...base, reason: d.reason }); return { block: true, blockReason: d.reason }; }
      pending.set(event.toolCallId ?? `${base.jobId}:${base.action}`, base);
    } catch (e) { log({ event: 'guard_error', error: String(e?.message ?? e) }); }
    return undefined;
  });
  // Per-reminder proof: one permanent receipt for each change that actually went through.
  api.on('after_tool_call', (event) => {
    const key = event?.toolCallId ?? `${event?.params?.jobId ?? event?.params?.id}:${event?.params?.action}`;
    const base = pending.get(key); if (!base) return;
    pending.delete(key);
    log({ event: event?.error ? 'failed' : 'done', ...base, error: event?.error ? String(event.error).slice(0, 200) : undefined });
  });
  console.log('[reminder-guard] registered ✓ (reminders change only from their own chat; receipts kept)');
}
