import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

// Network retry (DRO 2026-11-15, #1A: "retry every 30 seconds until it works, save the action for when an online
// notice comes in"). At 2:28pm an answer in the Domingo neighbour chat failed with "Network request for
// 'sendRichMessage' failed!". Core then posted "I couldn't confirm the reply reached Telegram..." five seconds
// later, over a connection that was already back, and the real answer was never sent.
// Now: a final answer whose Telegram send fails on a network error is saved. Core's stock notice for that chat is
// cancelled and the saved answer is sent in its place. If that also fails, it is retried every 30 seconds until
// Telegram accepts it; a late answer opens with one line saying the network dropped.
// Only network failures are retried. A send Telegram rejected (bad request, blocked, kicked) is left alone.

export const STOCK_NOTICE = /^I couldn['’]t confirm the reply reached Telegram\./;
const NETWORK_ERROR = /Network request for '[^']+' failed|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|socket hang up|fetch failed|timed out|timeout/i;
const OPENCLAW_BIN = "/opt/homebrew/bin/openclaw";
const DEFAULT_FILE = join(homedir(), "AlfredCode/Alfred-System/state/safety-guardrails/network-retry.json");
const TIMER = Symbol.for("alfred.safety-guardrails.network-retry.timer");

const present = (v) => v != null && String(v).trim() !== "";
export function chatIdOf(to) {
  const id = String(to ?? "").replace(/^telegram:/i, "").replace(/^(group|supergroup|channel|user):/i, "").split(":")[0];
  return /^-?\d+$/.test(id) ? id : null;
}

function cliSend({ accountId, chat, threadId, replyTo, content }) {
  return new Promise((resolve) => {
    const args = ["message", "send", "--channel", "telegram", "--account", accountId, "--target", chat, "--message", content, "--json"];
    if (replyTo) args.push("--reply-to", replyTo);
    if (threadId) args.push("--thread-id", threadId);
    let out = "";
    let child;
    try { child = spawn(OPENCLAW_BIN, args, { detached: true, stdio: ["ignore", "pipe", "ignore"] }); }
    catch (e) { resolve({ ok: false, why: String(e?.message || e) }); return; }
    child.stdout.on("data", (d) => { out += d; });
    child.on("error", (e) => resolve({ ok: false, why: String(e?.message || e) }));
    child.on("close", (code) => {
      const ok = code === 0 && /"messageId"/.test(out);
      resolve({ ok, why: ok ? null : (out.match(/"reason":\s*"([^"]+)"/)?.[1] ?? `exit ${code}`) });
    });
    child.unref();
  });
}

export function lateLine(delayMs) {
  const min = Math.max(1, Math.round(delayMs / 60000));
  return `Network dropped for a moment, so this answer is ${min} min late.`;
}

export function createNetworkRetry({ log = () => {}, send = cliSend, now = Date.now, file = DEFAULT_FILE,
  intervalMs = 30_000, maxAgeMs = 6 * 60 * 60 * 1000, recentMs = 2 * 60 * 1000, timers = true } = {}) {
  // Last few sends per chat, so a failure (which carries no topic or quoted message) can be matched to its route.
  const recent = new Map();
  let queue = load();
  // Texts this module is sending right now: they must not be tracked or swapped again by its own hooks.
  const own = new Set();

  function load() {
    try {
      const saved = JSON.parse(readFileSync(file, "utf8"));
      return Array.isArray(saved) ? saved.filter((e) => e && present(e.chat) && present(e.content)) : [];
    } catch { return []; }
  }
  function save() {
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify(queue), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    } catch (e) { log({ event: "error", via: "network_retry_save", error: String(e?.message || e) }); }
  }
  function schedule() {
    if (!timers) return;
    clearInterval(globalThis[TIMER]);
    globalThis[TIMER] = null;
    if (!queue.length) return;
    globalThis[TIMER] = setInterval(() => { tick().catch(() => {}); }, intervalMs);
    globalThis[TIMER].unref?.();
  }

  async function attempt(entry) {
    if (entry.inflight) return false;
    entry.inflight = true;
    const delayMs = now() - entry.failedAt;
    // A retry that lands at once needs no explanation; a late one says why it is late.
    const content = entry.attempts > 0 ? `${lateLine(delayMs)}\n\n${entry.content}` : entry.content;
    own.add(content);
    let result;
    try { result = await send({ accountId: entry.accountId, chat: entry.chat, threadId: entry.threadId, replyTo: entry.replyTo, content }); }
    catch (e) { result = { ok: false, why: String(e?.message || e) }; }
    own.delete(content);
    entry.inflight = false;
    entry.attempts += 1;
    if (result?.ok) {
      queue = queue.filter((e) => e !== entry);
      log({ event: "network_retry_delivered", chat: entry.chat, threadId: entry.threadId, replyTo: entry.replyTo, attempts: entry.attempts, delayMs });
    } else {
      log({ event: "network_retry_failed", chat: entry.chat, attempts: entry.attempts, why: result?.why ?? null });
    }
    save();
    schedule();
    return Boolean(result?.ok);
  }

  async function tick() {
    for (const entry of [...queue]) {
      if (now() - entry.failedAt > maxAgeMs) {
        queue = queue.filter((e) => e !== entry);
        log({ event: "network_retry_gave_up", chat: entry.chat, threadId: entry.threadId, attempts: entry.attempts, content: entry.content });
        save();
        continue;
      }
      await attempt(entry);
    }
    schedule();
  }

  // message_sending: remember the route of every Telegram send; swap core's stock notice for the saved answer.
  function onSending(event, ctx) {
    if ((ctx?.channelId ?? event?.metadata?.channel) !== "telegram") return;
    const chat = chatIdOf(event?.to ?? ctx?.conversationId);
    const content = String(event?.content ?? "");
    if (!chat || !content.trim() || own.has(content)) return;
    const threadRaw = event?.threadId ?? event?.metadata?.threadId;
    const threadId = present(threadRaw) ? String(threadRaw) : null;
    if (STOCK_NOTICE.test(content)) {
      const entry = [...queue].reverse().find((e) => e.chat === chat && e.attempts === 0 && now() - e.failedAt <= recentMs);
      if (!entry) return;
      // The notice names the comment that started the turn; the failed send may not have carried it.
      if (!entry.replyTo && present(ctx?.messageId) && /^\d+$/.test(String(ctx.messageId))) entry.replyTo = String(ctx.messageId);
      log({ event: "network_retry_notice_replaced", chat, threadId: entry.threadId, replyTo: entry.replyTo });
      attempt(entry).catch(() => {});
      return { cancel: true, cancelReason: "network_retry" };
    }
    const list = (recent.get(chat) ?? []).filter((r) => now() - r.at <= recentMs).slice(-7);
    const replyRaw = event?.replyToId ?? (present(ctx?.messageId) && /^\d+$/.test(String(ctx.messageId)) ? ctx.messageId : null);
    list.push({ at: now(), content, threadId, accountId: String(ctx?.accountId ?? "default"),
      replyTo: present(replyRaw) && String(replyRaw) !== String(threadId ?? "") ? String(replyRaw) : null });
    recent.set(chat, list);
  }

  // message_sent: a network failure saves the answer; a success clears a saved copy of the same text.
  function onSent(event, ctx) {
    const chat = chatIdOf(event?.to ?? ctx?.conversationId);
    if (!chat) return;
    const content = String(event?.content ?? "");
    if (event?.success === true) {
      const before = queue.length;
      queue = queue.filter((e) => !(e.chat === chat && !e.inflight && (e.content === content || e.sentText === content)));
      if (queue.length !== before) { save(); schedule(); }
      return;
    }
    if (event?.success !== false || !NETWORK_ERROR.test(String(event?.error ?? ""))) return;
    if (STOCK_NOTICE.test(content) || own.has(content)) return;
    const route = [...(recent.get(chat) ?? [])].reverse().find((r) => now() - r.at <= recentMs && !STOCK_NOTICE.test(r.content));
    const text = route?.content ?? content;
    if (!text.trim() || queue.some((e) => e.chat === chat && e.content === text)) return;
    queue.push({ chat, content: text, sentText: content, threadId: route?.threadId ?? null, replyTo: route?.replyTo ?? null,
      accountId: route?.accountId ?? String(ctx?.accountId ?? event?.accountId ?? "default"), failedAt: now(), attempts: 0 });
    log({ event: "network_retry_saved", chat, threadId: route?.threadId ?? null, replyTo: route?.replyTo ?? null, error: String(event?.error ?? "").slice(0, 200), content: text });
    save();
    schedule();
  }

  schedule();
  return { onSending, onSent, tick, pending: () => queue.map((e) => ({ ...e })) };
}
