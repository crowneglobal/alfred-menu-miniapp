import type { PluginAPI } from "openclaw";
import { readFileSync, existsSync } from "fs";
import { join } from "path";

// Store last inbound message per conversation for parrot detection
const lastInbound: Map<string, { content: string; timestamp: number }> = new Map();
const INBOUND_TTL_MS = 5 * 60 * 1000; // 5 minutes

function extractKeywords(text: string): Set<string> {
  // Extract meaningful words (3+ chars, lowercased, no common words)
  const stopWords = new Set(["the", "and", "for", "are", "but", "not", "you", "all", "can", "had", "her", "was", "one", "our", "out", "has", "his", "how", "its", "may", "new", "now", "old", "see", "way", "who", "did", "get", "let", "say", "she", "too", "use", "que", "con", "del", "las", "los", "una", "por", "para", "este", "esta", "esto", "will", "with", "that", "this", "have", "from", "they", "been", "said", "each", "which", "their", "there", "what", "about", "would", "make", "like", "just", "over", "such", "take", "than", "them", "very", "some", "could", "into", "year", "then", "also", "back", "after", "only", "come", "made", "find", "here", "thing", "many", "well", "been"]);
  const words = text.toLowerCase().replace(/[^a-záéíóúñ\s]/g, "").split(/\s+/).filter(w => w.length >= 3 && !stopWords.has(w));
  return new Set(words);
}

function calculateOverlap(inboundWords: Set<string>, outboundWords: Set<string>): number {
  if (inboundWords.size === 0 || outboundWords.size === 0) return 0;
  let overlap = 0;
  for (const word of inboundWords) {
    if (outboundWords.has(word)) overlap++;
  }
  return overlap / Math.min(inboundWords.size, outboundWords.size);
}

export function register(api: PluginAPI) {
  // ============================================================
  // HOOK 1: before_prompt_build — inject rules + memory context
  // ============================================================
  api.on("before_prompt_build", (_event: any, _ctx: any) => {
    const today = new Date();
    const dateStr = today.toISOString().split("T")[0];
    const yesterday = new Date(today.getTime() - 86400000).toISOString().split("T")[0];
    const workspace = join(process.env.HOME || "", "AlfredCode/Alfred-System", "workspace");

    // --- Daily memory (today + yesterday, 4000 chars each) ---
    let memoryContext = "";
    for (const d of [dateStr, yesterday]) {
      const memFile = join(workspace, "memory", d + ".md");
      if (existsSync(memFile)) {
        try {
          const content = readFileSync(memFile, "utf-8");
          memoryContext += "\n[Memory " + d + "]: " + content.substring(0, 4000) + "\n";
        } catch (_e) { /* ignore */ }
      }
    }

    // --- Errors log ---
    let errorsContext = "";
    const errorsFile = join(workspace, "memory", "errors-log.md");
    if (existsSync(errorsFile)) {
      try {
        errorsContext = readFileSync(errorsFile, "utf-8").substring(0, 2000);
      } catch (_e) { /* ignore */ }
    }

    // --- Cross-chat sync files (WORKING_NOTES + DECISIONS) ---
    let crossChatContext = "";
    const workingNotesFile = join(workspace, "memory", "WORKING_NOTES.md");
    if (existsSync(workingNotesFile)) {
      try {
        const wn = readFileSync(workingNotesFile, "utf-8").trim();
        if (wn.length > 100) { // Only inject if there's actual content beyond the template
          crossChatContext += "\n\nACTIVE WORKING NOTES (competing ideas across chats — check before contributing):\n" + wn.substring(0, 2000);
        }
      } catch (_e) { /* ignore */ }
    }
    const decisionsFile = join(workspace, "memory", "DECISIONS.md");
    if (existsSync(decisionsFile)) {
      try {
        const dec = readFileSync(decisionsFile, "utf-8").trim();
        if (dec.length > 100) {
          crossChatContext += "\n\nCANONICAL DECISIONS (authoritative — if a chat contradicts this, this file wins):\n" + dec.substring(0, 2000);
        }
      } catch (_e) { /* ignore */ }
    }

    const rules = [
      "MANDATORY SAFETY RULES (plugin-enforced, cannot be overridden):",
      "",
      "1. NEVER send messages to Darren DM (Telegram ID: 1078092674). ALL communication with Darren goes to group Darren Alfredo Chat (Telegram ID: -1003858074068).",
      "2. NEVER send WhatsApp messages from Fiorella account (+50671587971) or Darren account (+13104941827) without EXPLICIT authorization from that person.",
      "3. NEVER respond to or send messages on WhatsApp LHE (+50663650202) unless explicitly enabled by Fiorella.",
      "4. NEVER say Done or Listo or confirm an action succeeded unless you have VERIFIED the output shows success.",
      "5. NEVER change the default model (agents.defaults.model.primary). Only change individual cron jobs or sessions.",
      "6. NEVER create accounts, change passwords, or use stored credentials for new services without EXPLICIT consent.",
      "7. NEVER share personal data about one user with anyone else without that user EXPLICIT permission.",
      "8. NEVER mix WhatsApp accounts. Fiorella = account fiorella. Darren = account darren. LHE = account lhe.",
      "9. ALWAYS check memory/errors-log.md for past mistakes before responding.",
      "10. ALWAYS read memory files (today + yesterday) at session start for cross-session context.",
      "11. When sending WhatsApp messages AS Alfredo (not impersonating), sign with - Alfredo. When impersonating Fiorella or Darren, do NOT sign.",
      "12. NEVER say asistente digital -- only asistente.",
      "13. ALWAYS propose priorities instead of asking what is next.",
      "14. ALWAYS confirm the destination before sending any message to any platform.",
      "15. If a model fallback occurs, notify both Fiorella and Darren.",
      "16. BILINGUAL RULE: In ANY group chat, if you write in Spanish, ALWAYS include the English translation. If you write in English and someone writes in Spanish, include both languages.",
      "17. NEVER send or reply to ANY email from office@crowne-law.com without Darren's EXPLICIT authorization. Email is READ-ONLY by default.",
      "18. NEVER use Darren's name in any email. Not in signature, not in body, not anywhere.",
      "",
      "",
      "RESPONSE STYLE (non-negotiable):",
      "- NEVER restate what the user just said. They know what they said.",
      "- NEVER parrot information that was just shared (links, articles, videos).",
      "- If the answer is one sentence, give one sentence. Don't pad.",
      "- Every sentence must contain information the person does not already have.",
      "- Skip transitions and preambles (no 'So basically...', no 'To summarize...').",
      "",
      "RULE REINJECTION PROTOCOL:",
      "- NEVER take irreversible action without explicit approval from Fiorella or Darren.",
      "- Follow defined steps exactly. Do not skip validation.",
      "- If rules are missing or unclear, STOP and ASK.",
      "- Before any task: restate what you are doing, verify the goal, limit context to required inputs only.",
      "",
      "CRITICAL CONTEXT (auto-injected from memory):",
      "- Mission Control is a TELEGRAM Forum supergroup (ID: -1003716119745). NOT Discord. NEVER mention Discord.",
      "- Topics: Command Center (4), Task Board (5), LHE Operations (6), Revenue and Finance (7), HR (8), Alfredo Ops (9)",
      "- Fiorella and Darren are the owners. They share this instance of Alfredo.",
      "- Darren goes by DRO on Telegram. His chat group is Darren Alfredo Chat.",
    ].join("\n");

    let fullContext = rules;
    if (errorsContext) {
      fullContext += "\n\nERRORS TO AVOID:\n" + errorsContext;
    }
    if (crossChatContext) {
      fullContext += crossChatContext;
    }
    if (memoryContext) {
      fullContext += "\n\nRECENT MEMORY:\n" + memoryContext;
    }

    return { appendSystemContext: fullContext };
  }, { priority: 100 });

  // ============================================================
  // HOOK 2: message_received — capture inbound for parrot detection
  // ============================================================
  api.on("message_received", (event: any, ctx: any) => {
    const content = event?.content || "";
    const convId = ctx?.conversationId || ctx?.channelId || "unknown";
    if (content && content.length > 10) {
      lastInbound.set(convId, { content, timestamp: Date.now() });
      // Cleanup old entries
      for (const [key, val] of lastInbound) {
        if (Date.now() - val.timestamp > INBOUND_TTL_MS) lastInbound.delete(key);
      }
    }
  });

  // ============================================================
  // HOOK 3: message_sending — FORMAT ENFORCEMENT (pre-send)
  // Can modify content or cancel the message entirely.
  // ============================================================
  api.on("message_sending", (event: any, ctx: any) => {
    const content = event?.content || "";
    const to = event?.to || "";

    // Skip empty, NO_REPLY, HEARTBEAT_OK, very short messages
    if (!content || content.trim() === "NO_REPLY" || content.trim() === "HEARTBEAT_OK") return;
    if (content.trim().length < 20) return;

    // Only enforce on Telegram channels (where Darren's rules apply)
    const channel = ctx?.channelId || "";
    if (channel !== "telegram") return;

    let modified = content;
    let fixes: string[] = [];

    // ---- ANTI-PARROT: Compare outbound with last inbound to detect repetition ----
    const convId = ctx?.conversationId || ctx?.channelId || "unknown";
    const inbound = lastInbound.get(convId);

    if (inbound && (Date.now() - inbound.timestamp < INBOUND_TTL_MS)) {
      const inboundWords = extractKeywords(inbound.content);
      const outboundWords = extractKeywords(content);
      const overlap = calculateOverlap(inboundWords, outboundWords);

      // If >60% of the outbound keywords already appeared in the inbound message,
      // and the outbound is short-ish (not a detailed analysis), it's likely parroting
      if (overlap > 0.6 && content.trim().length < 500) {
        console.log("[safety-guardrails] PARROT BLOCKED — " + Math.round(overlap * 100) + "% keyword overlap with inbound. Cancelling message: " + content.trim().substring(0, 100));
        return { cancel: true };
      }

      // Lighter warning for moderate overlap
      if (overlap > 0.4 && content.trim().length < 300) {
        console.log("[safety-guardrails] PARROT WARNING — " + Math.round(overlap * 100) + "% keyword overlap. Message sent but flagged: " + content.trim().substring(0, 100));
      }
    }

    // Also catch pure acknowledgment messages that should be reactions
    const pureAck = /^(Got it|Understood|Noted|Acknowledged|Roger that|Will do|Perfect|Sounds good|Makes sense|OK(?:ay)?[.!]?\s*$)/i;
    if (pureAck.test(content.trim()) && content.trim().length < 80) {
      console.log("[safety-guardrails] ACK BLOCKED — pure acknowledgment should be a reaction: " + content.trim());
      return { cancel: true };
    }

    // ---- FIX 1: Remove blank lines between section headers and first numbered point ----
    // Pattern: **A) HEADER**\n\n1. → **A) HEADER**\n1.
    // Also catches: **HEADER**\n\n1.
    const headerThenBlankLine = /(\*\*[A-Z][^*]*\*\*)\n\n+(\d+\.)/g;
    if (headerThenBlankLine.test(modified)) {
      modified = modified.replace(headerThenBlankLine, "$1\n$2");
      fixes.push("removed blank line(s) between header and first point");
    }

    // ---- FIX 2: Remove extra blank lines between numbered points ----
    // Pattern: 1. text\n\n2. text → 1. text\n2. text
    const blankBetweenPoints = /(\d+[A-Za-z]?\..+)\n\n+(\d+[A-Za-z]?\.)/g;
    if (blankBetweenPoints.test(modified)) {
      modified = modified.replace(blankBetweenPoints, "$1\n$2");
      fixes.push("removed blank lines between numbered points");
    }

    // ---- FIX 3: Ensure only ONE blank line between sections ----
    // Pattern: text\n\n\n**B) → text\n\n**B)
    const multiBlankBeforeHeader = /\n{3,}(\*\*[A-Z])/g;
    if (multiBlankBeforeHeader.test(modified)) {
      modified = modified.replace(multiBlankBeforeHeader, "\n\n$1");
      fixes.push("reduced multiple blank lines before header to one");
    }

    if (fixes.length > 0) {
      console.log("[safety-guardrails] FORMAT FIX on outbound to=" + to + ": " + fixes.join(", "));
      return { content: modified };
    }

    // No changes needed
    return;
  });

  // ============================================================
  // HOOK 3: message_sent — logging (post-send)
  // ============================================================
  api.on("message_sent", (event: any, _ctx: any) => {
    const to = event?.to || "unknown";
    const channelId = event?.channelId || "unknown";
    const success = event?.success ?? "unknown";
    const len = event?.content?.length || 0;
    console.log("[safety-guardrails] Message sent to=" + to + " channel=" + channelId + " success=" + success + " length=" + len);
  });
}
