// Reminder posts (DRO 2026-11-01): every reminder shows how many days it has been running, e.g. "(54d)",
// and posts as a reply to the comment that asked for it. Reminders created before that comment was recorded
// find it once, on their first fire: the last message from a person in that chat/topic before the reminder
// was created (msg 10854 "Alfred remind us bi monthly…" for job 868604fc). The answer is saved, so the
// search never repeats.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { homedir } from "node:os";
import { runFixedSource } from "./retrieval/fixed-source.mjs";

const STATE_DB = join(homedir(), "AlfredCode/Alfred-System", "state", "openclaw.sqlite");
const BOT_USER_ID = "1675873115";
const HISTORY_OWNERS = new Set(["1078092674", "6623841750"]); // the history reader serves only these accounts
const DAY_MS = 86_400_000;

// "agent:main:cron:<id>…" is a reminder firing; "cron:<id>:failure" is a failure alert, never a reminder card.
export function reminderJobId(sessionKey) {
  const key = String(sessionKey ?? "");
  if (/:failure$/.test(key)) return null;
  return key.match(/(?:^|:)cron:([0-9a-f]{8}-[0-9a-f-]{27,})/i)?.[1] ?? null;
}

export function jobCreatedAt(jobId, file = STATE_DB) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare("SELECT json_extract(job_json, '$.createdAtMs') AS t, json_extract(job_json, '$.payload.env.ALFRED_ALERT_FEED') AS feed FROM cron_jobs WHERE job_id = ?").get(jobId);
    // An alert feed (camera alerts, DRO 2026-11-13 "get rid of the 0D thing") is not a reminder that has
    // been running for days; a job marked ALFRED_ALERT_FEED=1 carries no age tag.
    if (String(row?.feed ?? "") === "1") return null;
    return Number.isFinite(Number(row?.t)) ? Number(row.t) : null;
  } finally { db.close(); }
}

// "(54d)" at the end of the first line; one tag only, even if the text comes around again.
export function withAge(content, createdAtMs, now = Date.now()) {
  const text = String(content ?? "");
  if (!createdAtMs || !text.trim()) return text;
  const tag = `(${Math.max(0, Math.floor((now - createdAtMs) / DAY_MS))}d)`;
  const [first, ...rest] = text.split("\n");
  return [first.replace(/\s*\(\d+d\)$/, "") + " " + tag, ...rest].join("\n");
}

// Last message from a person in the chat/topic at or before the reminder's creation; the creator's own if present.
export async function findOriginMessage({ chat, threadId, createdAtMs, creatorId }, read = readHistory) {
  const sender = HISTORY_OWNERS.has(String(creatorId)) ? String(creatorId) : "1078092674";
  const scope = { accountId: "default", botUserId: Number(BOT_USER_ID), chatId: chat, threadId: threadId ? Number(threadId) : null, senderId: sender };
  const page = (offset, limit) => read(scope, offset, limit);
  const newest = (await page(0, 1))[0];
  if (!newest) return null;
  let lo = 1, hi = Number(newest.messageId) + 1;
  while (hi - lo > 40) {
    const mid = Math.floor((lo + hi) / 2);
    const m = (await page(mid, 1))[0];
    if (!m) { lo = mid; continue; }
    if (Date.parse(m.timestamp) <= createdAtMs) lo = Number(m.messageId) + 1; else hi = Number(m.messageId);
  }
  const before = (await page(hi + 1, 60)).filter(m => Date.parse(m.timestamp) <= createdAtMs && String(m.senderId) !== BOT_USER_ID);
  const own = before.find(m => String(m.senderId) === String(creatorId));
  return (own ?? before[0])?.messageId ?? null;
}

async function readHistory(scope, offset, limit) {
  const r = await runFixedSource({ scope, action: "read", phase: "current", offset, limit, order: "newest" });
  return r?.messages ?? [];
}
