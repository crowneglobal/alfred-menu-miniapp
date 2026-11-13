import test from "node:test";
import assert from "node:assert/strict";
import { reminderJobId, withAge, findOriginMessage } from "./reminder-card.mjs";

test("age tag goes on the first line, once", () => {
  const now = Date.parse("2026-11-18T14:00:00Z"), created = Date.parse("2026-09-25T13:15:47Z");
  assert.equal(withAge("Check in\nℹ️ card", created, now), "Check in (54d)\nℹ️ card");
  assert.equal(withAge("Check in (53d)\nx", created, now), "Check in (54d)\nx");
  assert.equal(withAge("Today", now, now), "Today (0d)");
});

test("only reminder firings carry a job id", () => {
  assert.equal(reminderJobId("agent:main:cron:868604fc-97c2-4534-9f10-7af0e3fd0dd2"), "868604fc-97c2-4534-9f10-7af0e3fd0dd2");
  assert.equal(reminderJobId("cron:868604fc-97c2-4534-9f10-7af0e3fd0dd2:failure"), null);
  assert.equal(reminderJobId("agent:main:telegram:group:-1"), null);
});

test("job 868604fc: finds 'Alfred remind us bi monthly…' (10854), the last person message before creation", async () => {
  const created = Date.parse("2026-09-25T13:15:47Z");
  // ids 9001..11000, one a minute; 10854 lands 41 s before creation, 10855 (bot) and later come after it.
  const msgs = [];
  for (let id = 9001; id <= 11000; id++) msgs.push({ messageId: String(id), senderId: id === 10855 || id % 7 === 0 ? "1675873115" : "1078092674", timestamp: new Date(created - 41_000 + (id - 10854) * 60_000).toISOString() });
  const read = async (_scope, offset, limit) => msgs.filter((m) => !offset || Number(m.messageId) < offset).slice(-limit).reverse();
  const found = await findOriginMessage({ chat: "-1001372947847", threadId: null, createdAtMs: created, creatorId: "1078092674" }, read);
  assert.equal(found, "10854");
});

test("an alert feed job carries no age tag; an ordinary reminder still does", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { jobCreatedAt, withAge } = await import("./reminder-card.mjs");
  const file = join(mkdtempSync(join(tmpdir(), "age-")), "s.sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE cron_jobs (job_id TEXT PRIMARY KEY, job_json TEXT)");
  const put = db.prepare("INSERT INTO cron_jobs VALUES (?, ?)");
  put.run("feed", JSON.stringify({ createdAtMs: 1000, payload: { kind: "command", env: { ALFRED_ALERT_FEED: "1" } } }));
  put.run("plain", JSON.stringify({ createdAtMs: 1000, payload: { kind: "command", env: { OTHER: "1" } } }));
  db.close();
  assert.equal(jobCreatedAt("feed", file), null);
  assert.equal(withAge("Entrance alert", jobCreatedAt("feed", file)), "Entrance alert");
  assert.equal(jobCreatedAt("plain", file), 1000);
  assert.match(withAge("Weigh in", jobCreatedAt("plain", file)), /^Weigh in \(\d+d\)$/);
});
