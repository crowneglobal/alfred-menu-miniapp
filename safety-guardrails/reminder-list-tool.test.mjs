import test from "node:test";
import assert from "node:assert/strict";
import { queryReminders, makeReminderListFactory } from "./reminder-list-tool.mjs";

// 275 jobs: the old cron.list page stopped at 200, so any reminder past it vanished from Alfred's view.
const all = Array.from({ length: 275 }, (_, i) => ({ id: `${String(i).padStart(8, "0")}-0000-0000-0000-000000000000`, name: `r${i}`, enabled: i % 5 !== 0,
  chatId: i === 261 ? "-1001372947847" : "-100999", threadId: null, schedule: null, createdAtMs: 0, nextRunAtMs: null, lastRunAtMs: null, lastStatus: null }));

test("a reminder past job 200 is still listed for its chat", () => {
  const r = queryReminders(all, { here: { chatId: "-1001372947847", threadId: null } });
  assert.deepEqual(r.reminders.map((x) => x.name), ["r261"]);
  assert.equal(queryReminders(all, { here: { chatId: "x" }, scope: "all", includeDisabled: true }).total, 275);
});

test("topic reminders stay in their topic; paused ones only on request", () => {
  const rows = [{ ...all[1], chatId: "-1", threadId: "7" }, { ...all[2], chatId: "-1", threadId: "8" }, { ...all[0], chatId: "-1", threadId: "7" }];
  assert.deepEqual(queryReminders(rows, { here: { chatId: "-1", threadId: 7 } }).reminders.map((x) => x.name), ["r1"]);
  assert.equal(queryReminders(rows, { here: { chatId: "-1", threadId: 7 }, includeDisabled: true }).total, 2);
});

test("only owners can list every chat", async () => {
  const f = makeReminderListFactory({ read: () => all, origins: () => ({}) });
  const guest = f.create({ sessionKey: "agent:main:telegram:group:-1001372947847", requesterSenderId: "42" });
  await assert.rejects(guest.execute("1", { scope: "all" }), /OWNER_ONLY/);
  const owner = f.create({ sessionKey: "agent:main:telegram:group:-1001372947847", requesterSenderId: "1078092674" });
  assert.equal((await owner.execute("1", { scope: "all" })).details.total, 220);
});
