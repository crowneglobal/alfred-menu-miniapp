import test from "node:test";
import assert from "node:assert/strict";
import { rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Point the module's receipt directory at a throwaway HOME before importing it.
const HOME = mkdtempSync(join(tmpdir(), "owner-send-preflight-"));
process.env.HOME = HOME;
const { issueOwnerSendPreflight, consumeOwnerSendPreflight, OWNER_PREFLIGHT_REASON } =
  await import("./owner-send-preflight.js");

test.after(() => { try { rmSync(HOME, { recursive: true, force: true }); } catch {} });

const OWNER = "6623841750";
const SEND = {
  channel: "telegram", conv: "-1004478984902",
  content: "@fiocarr, let's continue here with Alfred's Instagram.",
  replyTo: "793", threadId: "793", accountId: "1",
};
const allowOwner = { allow: true, reason: OWNER_PREFLIGHT_REASON };
const issue = (over = {}) => issueOwnerSendPreflight({ ...SEND, ownerSenderId: OWNER, decision: allowOwner, ...over });
const consume = (over = {}) => { let r; const ok = consumeOwnerSendPreflight({ ...SEND, ...over }, x => { r = x; }); return { ok, reject: r }; };

test("happy path: owner-addressed receipt admits the exact send once", () => {
  assert.equal(issue(), true);
  const { ok } = consume();
  assert.ok(ok, "receipt should admit the matching send");
  assert.equal(ok.reason, "solicited_owner_preflight");
  assert.equal(ok.by, OWNER);
});

test("single-use: a replay of the same send is rejected", () => {
  assert.equal(issue(), true);
  assert.ok(consume().ok);
  const { ok, reject } = consume();
  assert.equal(ok, null);
  assert.equal(reject, "receipt_missing");
});

test("non-owner verdict (not owner-addressed) mints no receipt", () => {
  assert.equal(issue({ decision: { allow: true, reason: "reply_quote" } }), false);
  assert.equal(consume().ok, null);
});

test("no owner authorization (allow=false) mints no receipt", () => {
  assert.equal(issue({ decision: { allow: false, reason: OWNER_PREFLIGHT_REASON } }), false);
  assert.equal(consume().ok, null);
});

test("missing owner sender id mints no receipt", () => {
  assert.equal(issue({ ownerSenderId: null }), false);
  assert.equal(consume().ok, null);
});

test("altered content fails the binding", () => {
  assert.equal(issue(), true);
  const { ok, reject } = consume({ content: SEND.content + " extra" });
  assert.equal(ok, null);
  assert.equal(reject, "receipt_missing");
});

test("altered destination (conv) fails the binding", () => {
  assert.equal(issue(), true);
  const { ok, reject } = consume({ conv: "-1009999999999" });
  assert.equal(ok, null);
  assert.equal(reject, "receipt_missing");
});

test("altered reply anchor fails the binding", () => {
  assert.equal(issue(), true);
  const { ok, reject } = consume({ replyTo: "999", threadId: "999" });
  assert.equal(ok, null);
  assert.equal(reject, "receipt_missing");
});

test("threadId-only vs replyTo-only anchor collapse to the same receipt", () => {
  // before_tool_call sees threadId=793; message_sending can arrive replyTo=793, threadId=null.
  assert.equal(issue({ replyTo: null, threadId: "793" }), true);
  const { ok } = consume({ replyTo: "793", threadId: null });
  assert.ok(ok, "topic anchor should match whether carried as threadId or replyTo");
});

test("account mismatch is rejected", () => {
  assert.equal(issue({ accountId: "1" }), true);
  const { ok, reject } = consume({ accountId: "6" });
  assert.equal(ok, null);
  assert.equal(reject, "receipt_account");
});

test("stale receipt beyond TTL is rejected and purged", async () => {
  // Issue, then fake an old createdAt by rewriting the receipt file mtime is awkward;
  // instead issue and assert that a far-future consume sees it expired via Date stub.
  assert.equal(issue(), true);
  const realNow = Date.now;
  Date.now = () => realNow() + 6 * 60 * 1000; // 6 min later, past the 5-min TTL
  try {
    const { ok, reject } = consume();
    assert.equal(ok, null);
    assert.equal(reject, "receipt_expired");
  } finally { Date.now = realNow; }
  // Purged: a later in-window consume finds nothing.
  assert.equal(consume().reject, "receipt_missing");
});

test("non-telegram channel never issues or consumes", () => {
  assert.equal(issue({ channel: "whatsapp" }), false);
  assert.equal(consume({ channel: "whatsapp" }).reject, "channel");
});
