// Reminder origin lock + orphan fallback.
// 1. A reminder created from a conversation always delivers to that exact chat/topic.
//    Cron add/update calls that target (or read) a different chat are blocked.
// 2. When the origin chat becomes unreachable (bot removed, chat gone, topic gone),
//    the job is paused and its creator gets a DM with Move / Cancel buttons.
//    "Move" is completed by sending /reminder_here in the new chat or topic.
import { readFileSync, writeFileSync, renameSync, existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { latestHumanMessage } from "./loose-post-guard.mjs";

// Data stays in the add-on's home folder even when the code runs from the live copy (~/AlfredCode/Alfred-System/live, DRO 2026-10-28).
const HERE = join(homedir(), "AlfredCode/Alfred-System", "extensions", "safety-guardrails");
export const STATE_FILE = join(HERE, "reminder-origins.json");
const DEFAULT_FALLBACK_OWNER = "1078092674";
const SWEEP_MS = 30 * 60_000;
const MOVE_TTL_MS = 7 * 24 * 3600_000;
const NS = "rmd";
const DEAD_TARGET = /bot was kicked|bot is not a member|chat not found|not enough rights to send|have no rights to send|group chat was upgraded|chat was deactivated|message thread not found|topic_deleted|TOPIC_CLOSED|bot was blocked by the user|user is deactivated|forbidden/i;

export const REMINDER_ORIGIN_POLICY = `REMINDER LOCATION RULE (enforced):
To list, check or find reminders, always use the reminder_list tool: it is complete. cron list and "openclaw gateway call cron.list" stop at 200 jobs and silently hide the rest.
A reminder or scheduled message always posts in the same group/topic (or DM) where it was requested. Never create or update a reminder that posts to, or reads history from, any other chat. The cron tool fills the delivery target from the current conversation automatically; omit delivery.channel/to. If the user wants a reminder somewhere else, tell them to ask for it from inside that group/topic. If a reminder's chat becomes unreachable, the system pauses it and DMs its creator buttons to move or cancel it; moving is finished by sending /reminder_here in the new chat.`;

// ---------- state ----------
export function loadState(file = STATE_FILE) {
  try {
    const s = JSON.parse(readFileSync(file, "utf8"));
    return { jobs: s.jobs ?? {}, orphans: s.orphans ?? {}, pendingMoves: s.pendingMoves ?? {} };
  } catch { return { jobs: {}, orphans: {}, pendingMoves: {} }; }
}
export function saveState(state, file = STATE_FILE) {
  const tmp = file + ".tmp";
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, file);
}

// ---------- parsing ----------
// agent:<agent>:<channel>:[<account>:]<group|direct|channel|dm>:<peer>[:topic:<n>][:thread:...]
export function originFromSessionKey(sessionKey) {
  if (typeof sessionKey !== "string") return null;
  const m = /^agent:[^:]+:([a-z0-9_-]+):(?:([^:]+):)?(group|direct|channel|dm):([^:]+)(?::topic:(\d+))?/i.exec(sessionKey);
  if (!m) return null;
  const [, channel, account, kind, peer, topic] = m;
  if (channel === "webchat") return null;
  return { channel: channel.toLowerCase(), accountId: account || undefined, kind: kind.toLowerCase(), chatId: peer, threadId: topic ? Number(topic) : null, sessionKey };
}

// Normalize a delivery target ("telegram:-100123:topic:5", "-100123", 1078) to {chatId, threadId}.
export function parseTarget(to, threadId) {
  if (to === undefined || to === null || to === "") return null;
  let s = String(to).trim().replace(/^(telegram|whatsapp|discord|slack|signal|imessage):/i, "");
  let topic = null;
  const t = /:topic:(\d+)$/.exec(s);
  if (t) { topic = Number(t[1]); s = s.slice(0, t.index); }
  const explicit = threadId === undefined || threadId === null || threadId === "" ? null : Number(threadId);
  return { chatId: s, threadId: explicit ?? topic };
}

const sameThread = (a, b) => (a ?? 1) === (b ?? 1); // Telegram General topic == no topic
export function targetMatchesOrigin(delivery, origin) {
  if (!delivery || !origin) return true;
  const ch = typeof delivery.channel === "string" ? delivery.channel.toLowerCase() : "";
  if (ch && ch !== "last" && ch !== origin.channel) return false;
  const target = parseTarget(delivery.to, delivery.threadId);
  if (!target) return delivery.threadId == null || sameThread(Number(delivery.threadId), origin.threadId);
  if (target.chatId !== origin.chatId) return false;
  if (origin.kind === "group" && target.threadId != null && !sameThread(target.threadId, origin.threadId)) return false;
  return true;
}

// Chat ids written into the reminder's own instructions (e.g. "check group -100123").
export function foreignChatRefs(text, origin) {
  if (typeof text !== "string" || !origin) return [];
  const ids = new Set(text.match(/-100\d{6,}/g) ?? []);
  ids.delete(origin.chatId);
  return [...ids];
}

function payloadText(job) {
  const p = job?.payload;
  if (!p || typeof p !== "object") return "";
  return [p.message, p.text].filter(x => typeof x === "string").join("\n");
}

function originDelivery(delivery, origin) {
  const out = { ...(delivery ?? {}), mode: "announce", channel: origin.channel, to: origin.chatId, bestEffort: false };
  if (origin.kind === "group" && origin.threadId != null) out.threadId = origin.threadId; else delete out.threadId;
  if (origin.accountId) out.accountId = origin.accountId; else delete out.accountId;
  return out;
}

const BLOCK_ELSEWHERE = o => `Blocked: reminders must post in the conversation where they were requested (${o.channel} ${o.chatId}${o.threadId != null ? " topic " + o.threadId : ""}). Omit delivery.channel/to so it posts here. If the user wants it in another group, they must ask for it from inside that group/topic.`;
const BLOCK_FOREIGN = ids => `Blocked: the reminder instructions reference another chat (${ids.join(", ")}). A reminder may only read from and post in the chat where it was requested. Rewrite it without other chat ids, or have the user create it from that chat.`;

// ---------- before_tool_call ----------
export function makeCronGuard({ state, save, log }) {
  const pending = new Map(); // toolCallId -> origin record for after_tool_call
  function before(event, ctx) {
    if (event?.toolName !== "cron") return;
    const params = event.params ?? {};
    const action = String(params.action ?? "").toLowerCase();
    if (action !== "add" && action !== "update") return;
    const origin = originFromSessionKey(ctx?.sessionKey);
    const job = params.job && typeof params.job === "object" ? params.job : params;
    const delivery = job.delivery && typeof job.delivery === "object" ? job.delivery : undefined;
    const mode = String(delivery?.mode ?? "").toLowerCase();
    if (mode === "webhook" || mode === "none") return;

    if (action === "add") {
      if (!origin) { log?.({ event: "reminder_origin_unknown", sessionKey: ctx?.sessionKey ?? null }); return; }
      if (!targetMatchesOrigin(delivery, origin)) return { block: true, blockReason: BLOCK_ELSEWHERE(origin) };
      const foreign = foreignChatRefs(payloadText(job), origin);
      if (foreign.length) return { block: true, blockReason: BLOCK_FOREIGN(foreign) };
      const fixedJob = { ...job, delivery: originDelivery(delivery, origin) };
      const creatorId = ctx?.requester?.senderId ?? (origin.kind === "direct" ? origin.chatId : null);
      // The reminder later posts as a reply to the comment that asked for it (DRO 2026-11-01): the creator's newest
      // message in this chat/topic, else anyone's. Accepted edge: a message sent while the turn ran can win.
      const originMessageId = latestHumanMessage(origin.chatId, origin.threadId, creatorId) ?? latestHumanMessage(origin.chatId, origin.threadId);
      if (ctx?.toolCallId) pending.set(ctx.toolCallId, { ...origin, accountId: origin.accountId ?? ctx?.requester?.accountId, creatorId, ...(originMessageId ? { originMessageId } : {}), at: Date.now() });
      const next = params.job && typeof params.job === "object" ? { ...params, job: fixedJob } : { ...fixedJob };
      log?.({ event: "reminder_origin_locked", chatId: origin.chatId, threadId: origin.threadId });
      return { params: next };
    }

    // update: may only move a job to the conversation it is being edited from.
    const id = params.jobId ?? params.id;
    const recorded = id ? state.jobs[id] : undefined;
    const touchesTarget = delivery && ["channel", "to", "threadId", "accountId"].some(k => k in delivery);
    if (touchesTarget) {
      if (!origin || !targetMatchesOrigin(delivery, origin)) {
        return { block: true, blockReason: origin ? BLOCK_ELSEWHERE(origin) : "Blocked: a reminder's chat can only be changed from inside the new chat (use /reminder_here there)." };
      }
      if (id) {
        state.jobs[id] = { ...(recorded ?? {}), ...origin, title: recorded?.chatId === origin.chatId ? recorded.title : undefined, creatorId: recorded?.creatorId ?? ctx?.requester?.senderId ?? null, at: Date.now() };
        delete state.orphans[id];
        save();
      }
      const fixedJob = { ...job, delivery: originDelivery(delivery, origin) };
      return { params: params.job && typeof params.job === "object" ? { ...params, job: fixedJob } : { ...fixedJob } };
    }
    const ref = recorded ?? origin;
    const foreign = foreignChatRefs(payloadText(job), ref);
    if (foreign.length) return { block: true, blockReason: BLOCK_FOREIGN(foreign) };
  }
  function after(event, ctx) {
    if (event?.toolName !== "cron" || !ctx?.toolCallId || !pending.has(ctx.toolCallId)) return;
    const rec = pending.get(ctx.toolCallId);
    pending.delete(ctx.toolCallId);
    if (event.error) return;
    const id = extractJobId(event.result);
    if (!id) { log?.({ event: "reminder_origin_no_id" }); return; }
    state.jobs[id] = rec;
    save();
  }
  return { before, after };
}

export function extractJobId(result) {
  const pick = o => (o && typeof o === "object" ? (typeof o.id === "string" ? o.id : typeof o.job?.id === "string" ? o.job.id : undefined) : undefined);
  const direct = pick(result) ?? pick(result?.details);
  if (direct) return direct;
  for (const c of Array.isArray(result?.content) ? result.content : []) {
    if (typeof c?.text !== "string") continue;
    try { const id = pick(JSON.parse(c.text)); if (id) return id; } catch {}
  }
  return undefined;
}

// ---------- Telegram Bot API ----------
function telegramToken(cfg, accountId) {
  const tg = cfg?.channels?.telegram ?? {};
  const acct = accountId || tg.defaultAccount || "default";
  const t = tg.accounts?.[acct]?.botToken ?? (acct === "default" ? tg.botToken : undefined);
  return typeof t === "string" && t.includes(":") ? t : undefined;
}
async function tgCall(token, method, body, fetchImpl = fetch) {
  const res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
  });
  return await res.json();
}

// ---------- orphan handling ----------
const cleanChatTitle = value => typeof value === "string" && value.trim() && !/^-?\d+$/.test(value.trim()) ? value.trim() : undefined;
const escapeAlertHtml = value => String(value).replace(/[\r\n]+/g, " ").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export function formatOrphanAlert(job, title, threadId) {
  const name = escapeAlertHtml(job.name || job.description || job.id);
  const where = escapeAlertHtml(cleanChatTitle(title) ?? "Group name unavailable");
  const target = parseTarget(job.delivery?.to, threadId ?? job.delivery?.threadId);
  const group = /^-100(\d+)$/.exec(target?.chatId ?? "");
  const topic = Number.isSafeInteger(target?.threadId) && target.threadId > 1 ? "/" + target.threadId : "";
  const link = group ? `https://t.me/c/${group[1]}${topic}` : undefined;
  const location = link ? `<a href="${link}">${where}</a>` : where;
  return {
    text: `Reminder Failed\n${name}\n${location}`,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: [
      [{ text: "Move to another group", callback_data: `${NS}:m:${job.id}` }],
      [{ text: "Cancel reminder", callback_data: `${NS}:c:${job.id}` }],
    ] },
  };
}
export function makeOrphanHandler({ state, save, log, getCfg, getCron, fetchImpl = fetch, now = () => Date.now() }) {
  const botIds = new Map();
  async function botId(token) {
    if (!botIds.has(token)) {
      const r = await tgCall(token, "getMe", {}, fetchImpl);
      if (!r?.ok) throw new Error("getMe failed");
      botIds.set(token, r.result.id);
    }
    return botIds.get(token);
  }
  function fallbackOwner() {
    try { const g = JSON.parse(readFileSync(join(HERE, "config.json"), "utf8")); if (g.reminderFallbackOwnerId) return String(g.reminderFallbackOwnerId); } catch {}
    return DEFAULT_FALLBACK_OWNER;
  }
  function creatorOf(job) {
    const rec = state.jobs[job.id];
    if (rec?.creatorId) return String(rec.creatorId);
    const o = originFromSessionKey(job.sessionKey);
    if (o?.channel === "telegram" && o.kind === "direct") return o.chatId;
    return fallbackOwner();
  }
  async function resolveChatTitle(job, target, relatedJobs = [job]) {
    if (!target.chatId) return undefined;
    const cfg = getCfg();
    for (const acct of [...new Set([job.delivery?.accountId, undefined])]) {
      const token = telegramToken(cfg, acct);
      if (!token) continue;
      try {
        const r = await tgCall(token, "getChat", { chat_id: target.chatId }, fetchImpl);
        const title = r?.ok && String(r.result?.id) === target.chatId ? cleanChatTitle(r.result?.title) : undefined;
        if (title) {
          for (const rec of Object.values(state.jobs)) if (rec.chatId === target.chatId) rec.title = title;
          for (const related of relatedJobs) state.jobs[related.id] = { ...(state.jobs[related.id] ?? {}), chatId: target.chatId, title };
          save();
          return title;
        }
      } catch { /* inaccessible metadata: use a previously verified title */ }
    }
    const rec = state.jobs[job.id];
    return !rec?.chatId || rec.chatId === target.chatId ? cleanChatTitle(rec?.title) : undefined;
  }
  async function orphan(job, reason) {
    if (!job?.id || state.orphans[job.id]) return false;
    const cfg = getCfg();
    const delivery = job.delivery ?? {};
    const target = parseTarget(delivery.to, delivery.threadId) ?? {};
    state.orphans[job.id] = { at: now(), reason: String(reason).slice(0, 200), chatId: target.chatId ?? null, threadId: target.threadId ?? null };
    save();
    try { await getCron()?.update(job.id, { enabled: false }); } catch (e) { log?.({ event: "reminder_orphan_pause_failed", jobId: job.id, error: String(e?.message ?? e) }); }
    const creator = creatorOf(job);
    const title = await resolveChatTitle(job, target);
    const alert = formatOrphanAlert(job, title, target.threadId);
    for (const acct of [...new Set([delivery.accountId, undefined])]) {
      const token = telegramToken(cfg, acct);
      if (!token) continue;
      try {
        const r = await tgCall(token, "sendMessage", { chat_id: creator, ...alert }, fetchImpl);
        if (r?.ok) { state.orphans[job.id].notified = { to: creator, messageId: r.result.message_id }; save(); log?.({ event: "reminder_orphan_notified", jobId: job.id, to: creator }); return true; }
        log?.({ event: "reminder_orphan_notify_failed", jobId: job.id, error: r?.description });
      } catch (e) { log?.({ event: "reminder_orphan_notify_failed", jobId: job.id, error: String(e?.message ?? e) }); }
    }
    return true;
  }
  // cron_changed: a run finished and could not deliver to its chat.
  async function onCronChanged(event) {
    if (event?.action === "removed") { delete state.jobs[event.jobId]; delete state.orphans[event.jobId]; save(); return; }
    if (event?.action !== "finished") return;
    const err = `${event.deliveryError ?? ""} ${event.error ?? ""}`;
    if (event.deliveryStatus !== "not-delivered" && !event.deliveryError) return;
    if (!DEAD_TARGET.test(err)) return;
    const jobs = (await getCron()?.list({ includeDisabled: true })) ?? [];
    const job = jobs.find(j => j.id === event.jobId);
    if (job) await orphan(job, err.trim());
  }
  // Periodic: is the bot still in every group a reminder posts to?
  async function sweep() {
    const cron = getCron();
    if (!cron) return;
    const cfg = getCfg();
    const jobs = (await cron.list({ includeDisabled: false })) ?? [];
    const byChat = new Map();
    for (const job of jobs) {
      const d = job.delivery;
      if (!d || String(d.mode ?? "announce") !== "announce") continue;
      const ch = String(d.channel ?? "").toLowerCase();
      if (ch !== "telegram" && !String(d.to ?? "").startsWith("telegram:")) continue;
      const t = parseTarget(d.to, d.threadId);
      if (!t || !t.chatId.startsWith("-")) continue; // DMs: nothing to be removed from
      const key = `${d.accountId ?? ""}|${t.chatId}`;
      if (!byChat.has(key)) byChat.set(key, { accountId: d.accountId, chatId: t.chatId, jobs: [] });
      byChat.get(key).jobs.push(job);
    }
    for (const { accountId, chatId, jobs: list } of byChat.values()) {
      const token = telegramToken(cfg, accountId);
      if (!token) continue;
      let dead = null;
      try {
        const r = await tgCall(token, "getChatMember", { chat_id: chatId, user_id: await botId(token) }, fetchImpl);
        if (r?.ok && ["left", "kicked"].includes(r.result?.status)) dead = `bot status ${r.result.status}`;
        else if (!r?.ok && (r?.error_code === 403 || (r?.error_code === 400 && DEAD_TARGET.test(r?.description ?? "")))) dead = r.description;
      } catch { /* network: try next sweep */ }
      if (dead) for (const job of list) await orphan(job, dead);
      else await resolveChatTitle(list[0], { chatId }, list);
    }
  }
  return { orphan, onCronChanged, sweep, creatorOf };
}

export function makeGroupSearch({ state, getCfg, readGroups = () => {
  const db = new DatabaseSync(join(homedir(), 'AlfredCode/Alfred-System', 'agents', 'main', 'agent', 'openclaw-agent.sqlite'), { readOnly: true });
  try { return db.prepare("SELECT session_key AS sessionKey, display_name AS title, account_id AS accountId FROM session_windows WHERE channel='telegram' AND chat_type='group'").all(); }
  finally { db.close(); }
} }) {
  return async ({ query, senderId, accountId, isOwner }) => {
    const normalize = x => String(x ?? 'default').toLowerCase();
    const allowed = new Set(Object.values(state.jobs).filter(j => String(j.creatorId) === String(senderId) && normalize(j.accountId) === normalize(accountId)).map(j => String(j.chatId)));
    const seen = new Set(); const out = [];
    for (const row of readGroups()) {
      const origin = originFromSessionKey(row.sessionKey);
      const title = cleanChatTitle(row.title);
      if (!origin || !/^-100\d+$/.test(origin.chatId) || !title || normalize(row.accountId ?? origin.accountId) !== normalize(accountId)) continue;
      if (!isOwner && !allowed.has(origin.chatId)) continue;
      if (!title.toLocaleLowerCase().includes(query.toLocaleLowerCase()) || seen.has(origin.chatId)) continue;
      seen.add(origin.chatId); out.push({ chatId: origin.chatId, title });
      if (out.length === 10) break;
    }
    return out;
  };
}

// ---------- buttons + /reminder_here ----------
export function makeMoveFlow({ state, save, log, getCron, isOwner, searchGroups = async () => [], now = () => Date.now() }) {
  const allowed = (senderId, jobId) => {
    const c = state.jobs[jobId]?.creatorId ?? state.orphans[jobId]?.notified?.to;
    return senderId && (String(senderId) === String(c) || isOwner(String(senderId)));
  };
  async function onButton(ctx) {
    const [op, jobId] = String(ctx.callback?.payload ?? "").split(":");
    if (!jobId || !["m", "c", "g"].includes(op)) return { handled: false };
    if (!allowed(ctx.senderId, jobId)) { await ctx.respond.reply({ text: "Only the person who created this reminder can change it." }); return { handled: true }; }
    const jobs = (await getCron()?.list({ includeDisabled: true })) ?? [];
    const job = jobs.find(j => j.id === jobId);
    if (!job) { await ctx.respond.editMessage({ text: "This reminder no longer exists." }); return { handled: true }; }
    const name = job.name || job.id;
    if (op === "g") {
      const pend = state.pendingMoves[String(ctx.senderId)];
      const index = Number(String(ctx.callback.payload).split(":")[2]);
      const target = pend?.groups?.[index];
      if (!pend || pend.jobId !== jobId || pend.until < now() || pend.searchChat !== String(ctx.callback.chatId) || (pend.accountId && pend.accountId !== ctx.accountId) || !Number.isInteger(index) || !target) {
        await ctx.respond.editMessage({ text: "Search expired. Press Move again.", buttons: [] });
        return { handled: true };
      }
      // Selection cannot change delivery or resume the reminder.
      await ctx.respond.editMessage({ text: `${target.title}\nhttps://t.me/c/${target.chatId.replace(/^-100/, "")}/1\n/reminder_here`, buttons: [] });
      return { handled: true };
    }
    if (op === "c") {
      await getCron().remove(jobId);
      delete state.jobs[jobId]; delete state.orphans[jobId];
      for (const [k, v] of Object.entries(state.pendingMoves)) if (v.jobId === jobId) delete state.pendingMoves[k];
      save();
      await ctx.respond.editMessage({ text: `🗑 Cancelled “${name}”.` });
      log?.({ event: "reminder_cancelled", jobId });
      return { handled: true };
    }
    state.pendingMoves[String(ctx.senderId)] = { jobId, until: now() + MOVE_TTL_MS, searchChat: String(ctx.callback.chatId ?? ctx.conversationId ?? ctx.senderId), accountId: ctx.accountId };
    save();
    await ctx.respond.editMessage({
      text: "Search new group\n/reminder_search <group name>",
      buttons: [],
    });
    return { handled: true };
  }
  async function onSearch(ctx) {
    const sender = String(ctx.senderId ?? "");
    const pend = state.pendingMoves[sender];
    const chat = originFromSessionKey(ctx.sessionKey)?.chatId ?? parseTarget(ctx.to)?.chatId;
    if (!pend || pend.until < now() || !allowed(sender, pend.jobId) || pend.searchChat !== chat || (pend.accountId && pend.accountId !== ctx.accountId)) return { text: "No reminder is waiting to be moved in this chat." };
    const query = String(ctx.args ?? "").trim().slice(0, 100);
    if (!query) return { text: "Search new group\n/reminder_search <group name>" };
    let groups;
    try { groups = await searchGroups({ query, senderId: sender, accountId: ctx.accountId, isOwner: isOwner(sender) }); }
    catch { return { text: "Group search unavailable. Try again." }; }
    if (state.pendingMoves[sender] !== pend || pend.until < now() || !allowed(sender, pend.jobId)) return { text: "Search expired. Press Move again." };
    pend.groups = groups;
    save();
    return { text: groups.length ? "Search new group" : "Search new group\nNo matching bot-known groups.", channelData: { telegram: { buttons: groups.map((g, i) => [{ text: g.title, callback_data: `${NS}:g:${pend.jobId}:${i}` }]) } } };
  }
  async function onCommand(ctx) {
    const sender = String(ctx.senderId ?? "");
    const pend = state.pendingMoves[sender];
    if (!pend || pend.until < now()) {
      if (pend) { delete state.pendingMoves[sender]; save(); }
      return { text: "No reminder is waiting to be moved. When one of your reminders loses its group, I'll DM you a Move button first." };
    }
    const origin = originFromSessionKey(ctx.sessionKey)
      ?? (ctx.to ? { channel: String(ctx.channelId ?? ctx.channel ?? "telegram"), kind: String(ctx.to).includes("-") ? "group" : "direct", ...parseTarget(ctx.to, ctx.messageThreadId), accountId: ctx.accountId } : null);
    if (!origin?.chatId) return { text: "I couldn't tell which chat this is. Try again from inside the group or topic." };
    const delivery = originDelivery({}, { ...origin, accountId: origin.accountId ?? ctx.accountId });
    try {
      await getCron().update(pend.jobId, { enabled: true, delivery });
    } catch (e) {
      log?.({ event: "reminder_move_failed", jobId: pend.jobId, error: String(e?.message ?? e) });
      return { text: "Moving the reminder failed. Nothing changed; it is still paused." };
    }
    state.jobs[pend.jobId] = { ...(state.jobs[pend.jobId] ?? {}), ...origin, title: state.jobs[pend.jobId]?.chatId === origin.chatId ? state.jobs[pend.jobId].title : undefined, accountId: delivery.accountId, creatorId: state.jobs[pend.jobId]?.creatorId ?? sender, at: now() };
    delete state.orphans[pend.jobId];
    delete state.pendingMoves[sender];
    save();
    const job = ((await getCron().list({ includeDisabled: true })) ?? []).find(j => j.id === pend.jobId);
    log?.({ event: "reminder_moved", jobId: pend.jobId, chatId: origin.chatId, threadId: origin.threadId });
    return { text: `✅ “${job?.name ?? pend.jobId}” will post here from now on.` };
  }
  return { onButton, onCommand, onSearch };
}

// ---------- wiring ----------
export function registerReminderOrigin(api, { log } = {}) {
  const state = loadState();
  const save = () => { try { saveState(state); } catch (e) { log?.({ event: "reminder_state_save_failed", error: String(e?.message ?? e) }); } };
  let cronRef, cfgRef = api.config;
  const getCron = () => cronRef?.();
  const getCfg = () => cfgRef ?? api.config;
  const capture = ctx => { if (ctx?.getCron) cronRef = ctx.getCron; if (ctx?.config) cfgRef = ctx.config; };
  const isOwner = id => {
    const tg = getCfg()?.channels?.telegram ?? {};
    const owners = new Set([...(tg.allowFrom ?? []), ...(tg.ownerAddressedSenderIds ?? []), DEFAULT_FALLBACK_OWNER].map(String));
    return owners.has(id);
  };

  const guard = makeCronGuard({ state, save, log });
  const orphans = makeOrphanHandler({ state, save, log, getCfg, getCron });
  const move = makeMoveFlow({ state, save, log, getCron, isOwner, searchGroups: makeGroupSearch({ state, getCfg }) });

  api.on("before_prompt_build", () => ({ appendSystemContext: REMINDER_ORIGIN_POLICY }), { priority: 104 });
  api.on("before_tool_call", guard.before, { priority: 104 });
  api.on("after_tool_call", guard.after);
  api.on("cron_changed", async (event, ctx) => { capture(ctx); try { await orphans.onCronChanged(event); } catch (e) { log?.({ event: "reminder_cron_changed_error", error: String(e?.message ?? e) }); } });

  let timer;
  api.on("gateway_start", (_event, ctx) => {
    capture(ctx);
    clearInterval(timer);
    const run = () => orphans.sweep().catch(e => log?.({ event: "reminder_sweep_error", error: String(e?.message ?? e) }));
    setTimeout(run, 2 * 60_000).unref?.();
    timer = setInterval(run, SWEEP_MS);
    timer.unref?.();
  });
  api.on("gateway_stop", () => clearInterval(timer));

  api.registerInteractiveHandler?.({ channel: "telegram", namespace: NS, handler: move.onButton });
  api.registerCommand?.({ name: "reminder_search", description: "Search new group for your paused reminder", acceptsArgs: true, requireAuth: false, handler: move.onSearch });
  api.registerCommand?.({
    name: "reminder_here",
    description: "Move your paused reminder into this group or topic",
    acceptsArgs: false,
    requireAuth: false, // authorization is the pending-move check (creator or owner only)
    handler: move.onCommand,
  });
  // Read/link access for the reminder post step (loose-post-guard): the job record and the comment it answers.
  return {
    job: (id) => state.jobs[id] ?? null,
    link: (id, messageId) => { if (!state.jobs[id]) return; state.jobs[id] = { ...state.jobs[id], originMessageId: String(messageId) }; save(); },
  };
}
