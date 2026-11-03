// #103A regression: msg 582 in -1004342097833 topic 418. An exec-completion
// heartbeat delivery borrowed DRO's 4-minute-old reply window and passed as
// "solicited". Run: node --test heartbeat-group-103A.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, recordInbound } from "./rules.js";

const conv = "-1009000103001", threadId = "418";
const owner = "1078092674";

test("103A: heartbeat into group with an open owner window is blocked", () => {
  recordInbound({ channel: "telegram", conv, threadId, trigger: "reply", senderId: owner }, Date.now() - 250_000);
  const d = decide({
    channel: "telegram", conv, threadId,
    content: "First heartbeat alert: I see the command completed successfully",
    sessionKey: `agent:main:telegram:group:${conv}:topic:${threadId}`,
    runId: "heartbeat:1793189751643", verifiedAutomation: true, isReply: false,
  });
  assert.equal(d.allow, false);
  assert.equal(d.reason, "heartbeat_group_unprompted");
});

test("103A: ordinary owner-window reply in the same group still allowed path is untouched", () => {
  recordInbound({ channel: "telegram", conv, threadId: "419", trigger: "reply", senderId: owner }, Date.now() - 1_000);
  const d = decide({
    channel: "telegram", conv, threadId: "419", content: "answer",
    sessionKey: `agent:main:telegram:group:${conv}:topic:419`, runId: "abc", isReply: false,
  });
  assert.notEqual(d.reason, "heartbeat_group_unprompted");
});

test("103A: heartbeat to a DM is not affected", () => {
  const d = decide({
    channel: "telegram", conv: "1078092674", threadId: null, content: "hb",
    sessionKey: "agent:main:main", runId: "heartbeat:1", verifiedAutomation: true, isReply: false,
  });
  assert.notEqual(d.reason, "heartbeat_group_unprompted");
});
