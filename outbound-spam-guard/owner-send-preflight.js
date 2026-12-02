import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, unlinkSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// Owner-solicited interactive preflight receipt (2026-11-07).
//
// The failing case: Fiorella (an owner) asks Alfred to post into a topic; the
// before_tool_call gate authenticates her as the sender who opened THIS run
// (turnAddressedFor resolves her id via the live sessionKey+runId turn stamp) and
// allows the send as solicited_owner_addressed. The message_sending gate then runs
// in a worker that has neither the sessionKey nor the in-memory turn stamp, so it
// cannot re-derive "the owner opened this run", re-judges the send as
// unsolicited_not_addressed, and cancels it (guard-log 2026-11-07T18:57:41, topic
// 793).
//
// manual-preflight.js already solves the identical before->sending cross-worker
// gap for AUTOMATION sends, keyed on core-owned ctx.cronDelivery. Interactive sends
// carry no such provenance at message_sending, so this receipt propagates the
// guard's OWN authenticated before_tool_call verdict instead: a single-use,
// disk-backed admission, issued ONLY when that verdict was solicited_owner_addressed
// for a verified owner, and bound to the exact chat + content + reply anchor. It
// grants no new authority — message_sending merely honors the owner authorization
// the guard already proved for this identical payload.
//
// Binding note: destination is the CHAT (channel+conv), not channel+conv+threadId.
// before_tool_call sees params.threadId (e.g. "793") while message_sending can
// arrive with threadId=null and the forum topic carried only by the reply anchor
// (replyTo===topic-root). The reply anchor is part of the binding, so the topic is
// still pinned; folding threadId into the destination instead would make the two
// stages compute different digests for the same authorized send.

const directory = join(process.env.HOME || "", "AlfredCode/Alfred-System/extensions/outbound-spam-guard/owner-send-preflight");
// A solicited reply lands seconds after before_tool_call. A short TTL keeps a
// never-delivered receipt from authorizing a late, unrelated same-text send.
const TTL_MS = 5 * 60 * 1000;
const MAX_RECEIPTS = 500;
// The only before_tool_call verdict that proves per-run owner authorization.
export const OWNER_PREFLIGHT_REASON = "solicited_owner_addressed";

const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const optionalId = value => (value == null || value === "" ? null : String(value));

function binding({ channel, conv, content, anchor }) {
  return hash([String(channel ?? ""), String(conv ?? ""), String(content ?? ""), optionalId(anchor)]);
}

// A topic send may carry the topic as threadId, as the reply anchor, or both;
// both stages collapse to the same value so the digest is stable.
function replyAnchor(replyTo, threadId) {
  return replyTo != null && replyTo !== "" ? replyTo : threadId;
}

// Issue at before_tool_call. Returns true when a receipt now exists for this exact
// owner-authorized send. No-op (false) for anything that is not an allowed,
// non-dry-run, solicited_owner_addressed telegram send with a known owner sender.
export function issueOwnerSendPreflight({ channel, conv, content, replyTo, threadId, accountId, ownerSenderId, decision }) {
  try {
    if (!decision || !decision.allow || decision.dryRun) return false;
    if (decision.reason !== OWNER_PREFLIGHT_REASON) return false;
    if (channel !== "telegram") return false;
    if (typeof content !== "string" || content === "") return false;
    if (ownerSenderId == null || String(ownerSenderId) === "") return false;
    const digest = binding({ channel, conv, content, anchor: replyAnchor(replyTo, threadId) });
    const receipt = {
      digest,
      accountId: optionalId(accountId),
      by: String(ownerSenderId),
      reason: decision.reason,
      createdAt: Date.now(),
    };
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    let retained = 0;
    for (const file of readdirSync(directory)) {
      if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
      try {
        const path = join(directory, file);
        if (Date.now() - statSync(path).mtimeMs > TTL_MS) unlinkSync(path);
        else retained++;
      } catch { /* another worker consumed it */ }
    }
    if (retained >= MAX_RECEIPTS) return false;
    try { writeFileSync(join(directory, digest + ".json"), JSON.stringify(receipt), { flag: "wx", mode: 0o600 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    return true;
  } catch { return false; } // never let a receipt-write bug block a send
}

// Consume at message_sending. Single-use: the receipt is unlinked before it is
// honored, so a replay, a stale receipt, or altered chat/content/anchor cannot pass.
// onReject receives a short diagnostic enum (no content/account/token value).
export function consumeOwnerSendPreflight({ channel, conv, content, replyTo, threadId, accountId }, onReject) {
  const reject = reason => { onReject?.(reason); return null; };
  try {
    if (channel !== "telegram") return reject("channel");
    if (typeof content !== "string") return reject("content");
    const digest = binding({ channel, conv, content, anchor: replyAnchor(replyTo, threadId) });
    const path = join(directory, digest + ".json");
    let receipt;
    try { receipt = JSON.parse(readFileSync(path, "utf8")); }
    catch (error) { return reject(error?.code === "ENOENT" ? "receipt_missing" : "receipt_unreadable"); }
    if (receipt.digest !== digest) return reject("receipt_binding");
    if (typeof receipt.createdAt !== "number"
        || Date.now() - receipt.createdAt > TTL_MS || Date.now() < receipt.createdAt) {
      try { unlinkSync(path); } catch { /* best effort */ }
      return reject("receipt_expired");
    }
    if (receipt.accountId !== null && receipt.accountId !== optionalId(accountId)) return reject("receipt_account");
    // Unlink must succeed before honoring: only one consumer may use this admission.
    try { unlinkSync(path); } catch { return reject("receipt_consumed"); }
    return { reason: "solicited_owner_preflight", by: receipt.by };
  } catch (error) { return reject("error:" + String(error?.message || error)); }
}

// Test-only: the on-disk receipt directory, so a harness can assert single-use.
export function _ownerSendPreflightDir() { return directory; }
