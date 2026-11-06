// #482A regression: DRO's "/new" in -1002167535790 topic 22900 (2026-11-06 10:15am) was
// logged addressed:false, so the host's "✅ New session started." was blocked as
// unsolicited_not_addressed. An owner's slash command or "New Session" now addresses Alfred.
// Run: node --test --test-timeout=20000 owner-host-command-482A.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, recordInbound, recordInboundState, detectTrigger, isAddressedToAlfred } from "./rules.js";

const conv = "-1009000482001";
const owner = "1078092674", guest = "555000111";

test("482A: owner /new, /reset, /status and New Session address Alfred", () => {
  for (const text of ["/new", "/reset", "/status", "/new@HostBot", "New Session", "new session", " NEW SESSION "]) {
    assert.equal(detectTrigger({ content: text, conv, senderId: owner }), "host_command", text);
    assert.equal(isAddressedToAlfred(text, undefined, owner), true, text);
  }
});

test("482A: a guest's /new or New Session, or a sentence about a new session, does not", () => {
  assert.equal(detectTrigger({ content: "/new", conv, senderId: guest }), null);
  assert.equal(detectTrigger({ content: "New Session", conv, senderId: guest }), null);
  assert.equal(detectTrigger({ content: "we need a new session", conv, senderId: owner }), null);
  assert.equal(detectTrigger({ content: "New session please", conv, senderId: owner }), null);
  assert.equal(detectTrigger({ content: "path /tmp/x", conv, senderId: owner }), null);
});

for (const text of ["/new", "New Session"]) {
  test(`482A: the host confirmation after owner "${text}" in a topic is allowed`, () => {
    const threadId = text === "/new" ? "22900" : "22901";
    const trigger = detectTrigger({ content: text, conv, senderId: owner });
    recordInbound({ channel: "telegram", conv, threadId, trigger, senderId: owner });
    recordInboundState({ channel: "telegram", conv, threadId, addressed: trigger != null, senderId: owner });
    const d = decide({
      channel: "telegram", conv, threadId, content: "✅ New session started.",
      sessionKey: `agent:main:telegram:group:${conv}:topic:${threadId}`, isReply: true, replyTo: threadId,
    });
    assert.equal(d.allow, true, d.reason);
    assert.notEqual(d.reason, "unsolicited_not_addressed");
  });
}
