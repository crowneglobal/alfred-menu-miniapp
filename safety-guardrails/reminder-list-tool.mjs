// reminder_list (DRO 2026-11-01): Alfred "found reminders, dropped them, found them again" because he listed them
// with `openclaw gateway call cron.list`, which returns only the first 200 jobs (275 exist) sorted by next run, so a
// different set fell off the page every few days. This tool reads every job from the scheduler's own store, so the
// answer is always complete. Read-only.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { homedir } from "node:os";
import { originFromSessionKey, loadState } from "./reminder-origin.mjs";

const TOOL_NAME = "reminder_list";
const STATE_DB = join(homedir(), "AlfredCode/Alfred-System", "state", "openclaw.sqlite");
const OWNERS = new Set(["1078092674", "6623841750"]);
const DAY_MS = 86_400_000;

export const PARAMETERS = { type: "object", additionalProperties: false, properties: {
  scope: { type: "string", enum: ["here", "all"], description: "here (default): reminders that post in this chat/topic. all: every chat (owners only)." },
  nameContains: { type: "string", minLength: 1, maxLength: 100, description: "Case-insensitive part of the reminder name." },
  includeDisabled: { type: "boolean", description: "Also list paused/finished reminders. Default false." },
} };

const chatOf = (to) => String(to ?? "").replace(/^telegram:/i, "").split(":")[0];

export function readReminders(file = STATE_DB) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT job_id, name, enabled, job_json, state_json FROM cron_jobs WHERE json_extract(job_json, '$.delivery.channel') = 'telegram'").all()
      .map((r) => {
        const job = JSON.parse(r.job_json), st = JSON.parse(r.state_json || "{}"), d = job.delivery ?? {};
        const topic = d.threadId ?? String(d.to ?? "").match(/:topic:(\d+)/)?.[1] ?? null;
        return { id: r.job_id, name: r.name, enabled: Boolean(r.enabled), chatId: chatOf(d.to), threadId: topic == null ? null : String(topic),
          schedule: job.schedule ?? null, createdAtMs: job.createdAtMs ?? null, nextRunAtMs: st.nextRunAtMs ?? null, lastRunAtMs: st.lastRunAtMs ?? null, lastStatus: st.lastStatus ?? null };
      });
  } finally { db.close(); }
}

export function queryReminders(all, { here, scope = "here", nameContains, includeDisabled = false, origins = {}, now = Date.now() }) {
  const needle = nameContains?.toLowerCase();
  const rows = all.filter((r) => (includeDisabled || r.enabled) && (!needle || r.name.toLowerCase().includes(needle)) &&
    (scope === "all" || (r.chatId === here.chatId && (here.threadId == null || r.threadId == null || r.threadId === String(here.threadId)))))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { total: rows.length, complete: true, reminders: rows.map((r) => ({
    ref: r.id.slice(0, 8).toUpperCase(), id: r.id, name: r.name, enabled: r.enabled, chatId: r.chatId, threadId: r.threadId,
    schedule: r.schedule, nextRun: r.nextRunAtMs ? new Date(r.nextRunAtMs).toISOString() : null, lastRun: r.lastRunAtMs ? new Date(r.lastRunAtMs).toISOString() : null,
    lastStatus: r.lastStatus, ageDays: r.createdAtMs ? Math.floor((now - r.createdAtMs) / DAY_MS) : null, originMessageId: origins[r.id]?.originMessageId ?? null,
  })) };
}

export function makeReminderListFactory({ read = readReminders, origins = () => loadState().jobs } = {}) {
  return { contextVersion: 2, create(ctx) {
    const here = originFromSessionKey(ctx?.sessionKey);
    if (!here) return null;
    const owner = OWNERS.has(String(ctx?.requesterSenderId ?? ""));
    return { name: TOOL_NAME, label: "List reminders", parameters: PARAMETERS,
      description: "The complete list of scheduled reminders (never paged or cut off). Use this, not cron list or `openclaw gateway call cron.list`, whenever someone asks what reminders exist, whether one is still active, or to find one by name. Default: reminders posting in this chat/topic. ref is the short Ref shown on reminder cards; use id with the cron tool to change one.",
      async execute(_id, args = {}) {
        if (Object.keys(args).some((k) => !(k in PARAMETERS.properties))) throw Error("INVALID_REMINDER_LIST_ARGUMENTS");
        if (args.scope === "all" && !owner) throw Error("REMINDER_LIST_ALL_CHATS_OWNER_ONLY");
        const result = queryReminders(read(), { ...args, here, origins: origins() });
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      } };
  } };
}

export function registerReminderList(api, deps) {
  api.registerTool(makeReminderListFactory(deps), { names: [TOOL_NAME], optional: false });
}
