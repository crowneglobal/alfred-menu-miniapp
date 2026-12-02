import type { PluginAPI } from "openclaw";
import { readFileSync, writeFileSync, existsSync, appendFileSync, mkdirSync } from "fs";
import { join } from "path";
import { execSync } from "child_process";

const WORKSPACE = join(process.env.HOME || "", "AlfredCode/Alfred-System", "workspace");
const TOOLS_MD = join(WORKSPACE, "TOOLS.md");
const RULES_GROUP = "telegram:-1003547617051:1"; // Alfred Rules Manners Writing Etiquette, topic 1
const RULES_LOG = join(WORKSPACE, "memory", "rules-log.md");
const DATA_DIR = join(process.env.HOME || "", "AlfredCode/Alfred-System", "extensions", "rules-enforcer", "data");
const MENTION_TRACKER_FILE = join(DATA_DIR, "mention-tracker.json");
const SENDER_MAP_FILE = join(DATA_DIR, "sender-map.json");

// ── Config ──
const MENTION_THRESHOLD = 3;           // mentions before DM
const MENTION_WINDOW_MS = 2 * 60 * 60 * 1000;  // 2 hours — only count mentions within this window
const DM_COOLDOWN_MS = 4 * 60 * 60 * 1000;     // don't DM same person more than once per 4 hours

// ── Debounce for #Rules ──
const recentRules: Map<string, number> = new Map();
const DEDUP_WINDOW_MS = 60 * 1000;

// ── Types ──
interface MentionEntry {
  username: string;
  chatId: string;
  chatName: string;
  messageIds: string[];
  timestamps: number[];
  topicId?: string;
}

interface MentionTracker {
  // key = "username:chatId"
  mentions: Record<string, MentionEntry>;
  // key = "username:chatId" → last DM timestamp
  lastDm: Record<string, number>;
}

interface SenderMap {
  // username (lowercase, no @) → telegram numeric ID
  [username: string]: string;
}

// ── Persistence helpers ──
function ensureDataDir() {
  if (!existsSync(DATA_DIR)) {
    mkdirSync(DATA_DIR, { recursive: true });
  }
}

function loadMentionTracker(): MentionTracker {
  ensureDataDir();
  if (existsSync(MENTION_TRACKER_FILE)) {
    try {
      return JSON.parse(readFileSync(MENTION_TRACKER_FILE, "utf-8"));
    } catch { /* corrupted, reset */ }
  }
  return { mentions: {}, lastDm: {} };
}

function saveMentionTracker(tracker: MentionTracker) {
  ensureDataDir();
  writeFileSync(MENTION_TRACKER_FILE, JSON.stringify(tracker, null, 2), "utf-8");
}

function loadSenderMap(): SenderMap {
  ensureDataDir();
  if (existsSync(SENDER_MAP_FILE)) {
    try {
      return JSON.parse(readFileSync(SENDER_MAP_FILE, "utf-8"));
    } catch { /* corrupted, reset */ }
  }
  return {};
}

function saveSenderMap(map: SenderMap) {
  ensureDataDir();
  writeFileSync(SENDER_MAP_FILE, JSON.stringify(map, null, 2), "utf-8");
}

// ── Mention parsing ──
function extractMentions(text: string): string[] {
  // Match @username patterns (Telegram usernames: 5-32 chars, a-z, 0-9, underscores)
  const matches = text.match(/@([a-zA-Z0-9_]{5,32})/g);
  if (!matches) return [];
  // Return unique, lowercase, without @
  const seen = new Set<string>();
  return matches
    .map(m => m.slice(1).toLowerCase())
    .filter(u => {
      if (seen.has(u)) return false;
      seen.add(u);
      return true;
    });
}

// ── Chat ID helpers ──
// Event shape: { from, content, timestamp, metadata }
// metadata: { to, provider, surface, threadId, messageId, senderId, senderName, senderUsername, ... }
// ctx: { channelId, accountId, conversationId }

function extractChatId(event: any, ctx: any): string {
  const meta = event?.metadata || {};
  // meta.to = "telegram:-1003547617051", extract just the numeric part
  const to = meta.to || "";
  const match = to.match(/:(-?\d+)/);
  return match ? match[1] : (ctx?.conversationId || "");
}

function extractTopicId(event: any, ctx: any): string | undefined {
  const meta = event?.metadata || {};
  return meta.threadId ? String(meta.threadId) : undefined;
}

function extractMessageId(event: any, ctx: any): string {
  const meta = event?.metadata || {};
  return meta.messageId || "";
}

function extractSenderId(event: any, ctx: any): string {
  const meta = event?.metadata || {};
  return meta.senderId || "";
}

function extractSenderUsername(event: any, ctx: any): string {
  const meta = event?.metadata || {};
  const username = meta.senderUsername || "";
  return username.replace(/^@/, "").toLowerCase();
}

function getBotUsername(): string {
  // Alfred's bot username — skip self-mentions
  return "alfred4bot";
}

// ── Deep link builder ──
function buildDeepLink(chatId: string, topicId?: string, messageId?: string): string {
  // Telegram deep link format: https://t.me/c/{positive_chat_id}/{topic_id}/{message_id}
  // Chat IDs are negative, we need to strip the -100 prefix for the link
  let positiveChatId = chatId.replace(/^-100/, "");
  if (positiveChatId.startsWith("-")) positiveChatId = positiveChatId.slice(1);

  let link = `https://t.me/c/${positiveChatId}`;
  if (topicId) link += `/${topicId}`;
  if (messageId) link += `/${messageId}`;
  return link;
}

// ── DM sender ──
function sendNudgeDm(username: string, chatName: string, deepLink: string, mentionCount: number) {
  const message = `Hey @${username} — you've been tagged ${mentionCount} times in ${chatName} without responding. Check it out: ${deepLink}`;

  try {
    // Try DM via username
    execSync(
      `openclaw message send --channel telegram --target "@${username}" --message ${JSON.stringify(message)}`,
      { timeout: 15000, stdio: "pipe" }
    );
    console.log(`[rules-enforcer] ✅ Nudge DM sent to @${username}`);
    return true;
  } catch (err: any) {
    console.error(`[rules-enforcer] ❌ Failed to DM @${username}:`, err?.message || err);

    // Fallback: try with numeric ID from sender map
    const senderMap = loadSenderMap();
    const numericId = senderMap[username.toLowerCase()];
    if (numericId) {
      try {
        execSync(
          `openclaw message send --channel telegram --target "${numericId}" --message ${JSON.stringify(message)}`,
          { timeout: 15000, stdio: "pipe" }
        );
        console.log(`[rules-enforcer] ✅ Nudge DM sent to ${username} via ID ${numericId}`);
        return true;
      } catch (err2: any) {
        console.error(`[rules-enforcer] ❌ Fallback DM also failed for ${username} (${numericId}):`, err2?.message || err2);
      }
    }
    return false;
  }
}

// ── Prune old mentions outside the time window ──
function pruneOldMentions(tracker: MentionTracker): MentionTracker {
  const now = Date.now();
  for (const key of Object.keys(tracker.mentions)) {
    const entry = tracker.mentions[key];
    const validIndices: number[] = [];
    for (let i = 0; i < entry.timestamps.length; i++) {
      if (now - entry.timestamps[i] < MENTION_WINDOW_MS) {
        validIndices.push(i);
      }
    }
    if (validIndices.length === 0) {
      delete tracker.mentions[key];
    } else {
      entry.timestamps = validIndices.map(i => entry.timestamps[i]);
      entry.messageIds = validIndices.map(i => entry.messageIds[i]);
    }
  }

  // Also prune old DM cooldowns
  for (const key of Object.keys(tracker.lastDm)) {
    if (now - tracker.lastDm[key] > DM_COOLDOWN_MS * 2) {
      delete tracker.lastDm[key];
    }
  }

  return tracker;
}

// ══════════════════════════════════════════
// ── #Rules handler (existing) ──
// ══════════════════════════════════════════

function cleanOldEntries() {
  const now = Date.now();
  for (const [key, ts] of recentRules) {
    if (now - ts > DEDUP_WINDOW_MS) recentRules.delete(key);
  }
}

function extractRuleText(message: string): string {
  return message.replace(/#Rules?\b/gi, "").trim();
}

function getSenderName(event: any): string {
  return event?.senderName || event?.sender?.name || event?.sender?.label || "Unknown";
}

function getChatName(event: any, ctx: any): string {
  const meta = event?.metadata || {};
  return meta.channelName || ctx?.conversationLabel || ctx?.groupSubject || event?.from || "Unknown chat";
}

function appendToToolsMd(ruleText: string, sender: string, chatName: string, date: string) {
  if (!existsSync(TOOLS_MD)) return;
  const entry = [
    "",
    `### Auto-captured Rule (${sender}, ${date}) #Rules`,
    `- Source: ${chatName}`,
    `- Rule: ${ruleText}`,
    "",
  ].join("\n");
  appendFileSync(TOOLS_MD, entry, "utf-8");
}

function logRule(ruleText: string, sender: string, chatName: string, date: string) {
  const logDir = join(WORKSPACE, "memory");
  if (!existsSync(logDir)) return;
  const entry = `- [${date}] ${sender} in ${chatName}: ${ruleText}\n`;
  if (!existsSync(RULES_LOG)) {
    writeFileSync(RULES_LOG, "# Rules Log — Auto-captured #Rules\n\n" + entry, "utf-8");
  } else {
    appendFileSync(RULES_LOG, entry, "utf-8");
  }
}

function forwardToRulesGroup(ruleText: string, sender: string, chatName: string, date: string) {
  const message = [
    `**Auto-Captured Rule — ${sender} (${date})**`,
    "",
    `1. Source: ${chatName}`,
    `2. Rule: ${ruleText}`,
  ].join("\n");
  try {
    execSync(
      `openclaw message send --channel telegram --target "${RULES_GROUP}" --message ${JSON.stringify(message)}`,
      { timeout: 15000, stdio: "pipe" }
    );
    console.log("[rules-enforcer] Forwarded rule to Rules group");
  } catch (err: any) {
    console.error("[rules-enforcer] Failed to forward rule:", err?.message || err);
  }
}

function handleRulesDetection(content: string, event: any, ctx: any) {
  if (!/#Rules?\b/i.test(content)) return;

  cleanOldEntries();
  const dedupKey = content.substring(0, 200);
  if (recentRules.has(dedupKey)) {
    console.log("[rules-enforcer] Duplicate rule detected, skipping");
    return;
  }
  recentRules.set(dedupKey, Date.now());

  const sender = getSenderName(event);
  const chatName = getChatName(event, ctx);
  const date = new Date().toISOString().split("T")[0];
  const ruleText = extractRuleText(content);

  console.log(`[rules-enforcer] #Rules detected from ${sender} in ${chatName}`);

  try {
    appendToToolsMd(ruleText, sender, chatName, date);
    console.log("[rules-enforcer] Saved to TOOLS.md");
  } catch (err: any) {
    console.error("[rules-enforcer] Failed to save to TOOLS.md:", err?.message);
  }

  try {
    logRule(ruleText, sender, chatName, date);
  } catch (err: any) {
    console.error("[rules-enforcer] Failed to log rule:", err?.message);
  }

  setTimeout(() => {
    forwardToRulesGroup(ruleText, sender, chatName, date);
  }, 500);
}

// ══════════════════════════════════════════
// ── Auto-Nudge handler (new) ──
// ══════════════════════════════════════════

function handleMentionTracking(content: string, event: any, ctx: any) {
  const chatId = extractChatId(event, ctx);
  if (!chatId) return; // can't track without a chat ID

  const topicId = extractTopicId(event, ctx);
  const messageId = extractMessageId(event, ctx);
  const senderId = extractSenderId(event, ctx);
  const senderUsername = extractSenderUsername(event, ctx);
  const chatName = getChatName(event, ctx);
  const botUsername = getBotUsername();
  const now = Date.now();

  // ── Step 1: Learn sender mapping ──
  // Every message teaches us who has what ID
  if (senderUsername && senderId) {
    const senderMap = loadSenderMap();
    const key = senderUsername.toLowerCase();
    if (senderMap[key] !== senderId) {
      senderMap[key] = senderId;
      saveSenderMap(senderMap);
      console.log(`[rules-enforcer] 📇 Learned: @${key} = ${senderId}`);
    }
  }

  // ── Step 2: Clear mentions for the sender ──
  // If this person just sent a message in this chat, they've "responded" — reset their counter
  if (senderUsername) {
    const tracker = loadMentionTracker();
    const trackerKey = `${senderUsername.toLowerCase()}:${chatId}`;
    if (tracker.mentions[trackerKey]) {
      delete tracker.mentions[trackerKey];
      saveMentionTracker(tracker);
      console.log(`[rules-enforcer] ✅ @${senderUsername} responded in ${chatId} — counter reset`);
    }
  }

  // ── Step 3: Track new mentions ──
  const mentions = extractMentions(content);
  if (mentions.length === 0) return;

  // Filter out self-mentions (bot) and the sender themselves
  const relevantMentions = mentions.filter(u =>
    u !== botUsername && u !== senderUsername.toLowerCase()
  );
  if (relevantMentions.length === 0) return;

  let tracker = loadMentionTracker();
  tracker = pruneOldMentions(tracker);

  for (const username of relevantMentions) {
    const trackerKey = `${username}:${chatId}`;

    if (!tracker.mentions[trackerKey]) {
      tracker.mentions[trackerKey] = {
        username,
        chatId,
        chatName,
        messageIds: [],
        timestamps: [],
        topicId,
      };
    }

    const entry = tracker.mentions[trackerKey];
    entry.timestamps.push(now);
    if (messageId) entry.messageIds.push(messageId);
    // Update topic in case it changed
    if (topicId) entry.topicId = topicId;

    console.log(`[rules-enforcer] 📌 @${username} mentioned in ${chatName} — count: ${entry.timestamps.length}/${MENTION_THRESHOLD}`);

    // ── Step 4: Check threshold ──
    if (entry.timestamps.length >= MENTION_THRESHOLD) {
      // Check cooldown
      const lastDmKey = trackerKey;
      const lastDmTime = tracker.lastDm[lastDmKey] || 0;
      if (now - lastDmTime < DM_COOLDOWN_MS) {
        console.log(`[rules-enforcer] ⏳ @${username} already DM'd recently, cooldown active`);
        continue;
      }

      // Build deep link to the FIRST unanswered mention
      const firstMessageId = entry.messageIds[0] || undefined;
      const deepLink = buildDeepLink(chatId, entry.topicId, firstMessageId);

      console.log(`[rules-enforcer] 🔔 THRESHOLD HIT for @${username} in ${chatName} — sending nudge DM`);

      // Send DM (async, don't block the event loop)
      const capturedUsername = username;
      const capturedChatName = chatName;
      const capturedDeepLink = deepLink;
      const capturedCount = entry.timestamps.length;

      setTimeout(() => {
        const sent = sendNudgeDm(capturedUsername, capturedChatName, capturedDeepLink, capturedCount);
        if (sent) {
          // Log the nudge
          const logDir = join(WORKSPACE, "memory");
          if (existsSync(logDir)) {
            const date = new Date().toISOString().split("T")[0];
            const logEntry = `- [${new Date().toISOString()}] Nudge DM sent to @${capturedUsername} for ${capturedChatName} (${capturedCount} mentions)\n`;
            const nudgeLog = join(logDir, "nudge-log.md");
            if (!existsSync(nudgeLog)) {
              writeFileSync(nudgeLog, "# Auto-Nudge Log\n\n" + logEntry, "utf-8");
            } else {
              appendFileSync(nudgeLog, logEntry, "utf-8");
            }
          }
        }
      }, 1000);

      // Record DM time and reset mentions
      tracker.lastDm[lastDmKey] = now;
      delete tracker.mentions[trackerKey];
    }
  }

  saveMentionTracker(tracker);
}

// ══════════════════════════════════════════
// ── Plugin registration ──
// ══════════════════════════════════════════

export function register(api: PluginAPI) {
  // Handler for outbound messages (sent by Alfred) — track mentions we make ourselves
  api.on("message_sent", (event: any, ctx: any) => {
    const content = event?.content || event?.text || event?.body || event?.message || "";
    if (!content) return;
    // Only track mentions in outbound, don't process #Rules (that's for inbound only)
    handleMentionTracking(content, event, ctx);
  });

  // Single message handler — one scan, multiple pattern checks
  api.on("message_received", (event: any, ctx: any) => {
    // Debug: log what we actually receive
    try {
      const eventKeys = event ? Object.keys(event).join(",") : "null";
      const ctxKeys = ctx ? Object.keys(ctx).join(",") : "null";
      console.log(`[rules-enforcer] 📨 message_received fired — event keys: [${eventKeys}] ctx keys: [${ctxKeys}]`);
      console.log(`[rules-enforcer] 📨 event.from=${event?.from} ctx.conversationId=${ctx?.conversationId}`);
      if (event?.metadata) {
        console.log(`[rules-enforcer] 📨 metadata keys: [${Object.keys(event.metadata).join(",")}]`);
        // R0 (2026-10-27): never log message metadata; it can carry message text.
      }
    } catch (dbgErr: any) {
      console.error(`[rules-enforcer] Debug log error:`, dbgErr?.message);
    }

    const content = event?.content || event?.text || event?.body || event?.message || "";
    if (!content) {
      console.log("[rules-enforcer] ⚠️ No content found in event, skipping");
      return;
    }

    // R0 (2026-10-27): never log message text (it would capture /pin codes and private messages).

    // Pattern 1: #Rules detection
    handleRulesDetection(content, event, ctx);

    // Pattern 2: @mention tracking + auto-nudge
    handleMentionTracking(content, event, ctx);
  });

  console.log("[rules-enforcer] Plugin registered ✓ — watching for: #Rules, @mention auto-nudge");
}
