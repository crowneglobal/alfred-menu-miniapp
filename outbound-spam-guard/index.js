import { validatedCronScriptTool, validateCronScriptPayload, requiresCronScriptPreflight } from "./cron-script-provenance.js";
import { describeManualParams, describeManualPayload } from "./manual-payload.js";
import { issueManualPreflight, consumeManualPreflight } from "./manual-preflight.js";
import { issueOwnerSendPreflight, consumeOwnerSendPreflight, OWNER_PREFLIGHT_REASON } from "./owner-send-preflight.js";
import { validatedCronProvenance } from "./cron-provenance.js";
import { decide, isAutomationSession, recordInbound, recordInboundState, recordAutomationSession, recordAutomationBreadcrumb, automationBreadcrumbAge, recordTopicName, lookupTopicName, detectTrigger, parseTarget, parseSessionKey, logLine, readConfig, threadKey, recordInboundMessage, isAddressedToAlfred, hasGuestSyncMarker, hasSyncSignal, isCommand, recordSyncedThread, resetTurnSends, rapidFireCheck, recordSelfMessage, replyTargetsSelf, isOwnerSender, isOwnerBridgeSender, recordOwnerAddressed, looksLikeMirroredHelperInbound, lookupAddressed, lookupParent, nativeOwnerRequestDispatch, ownerQueueCardDedupContent, stampTurnAddressed, clearTurnAddressed, sweepTurnAddressed, recordCallbackInbound, lookupCallbackInbound, turnAddressedFor, recordOriginatedThread, recordFscTrigger, fscTriggerFresh, crashReasonFor, failureNoticeRewrite, isFailureOrEmptyNotice, looksLikePostSendNarration, noteToolSend, recentToolSend, isEmptyAnswerNotice, recordInboundExplicitness, latestInboundUnaddressed, stripBareTelegramIds, hyperlinkOutbound } from "./rules.js";
import { readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url));

// HOOK 4 content-hash dedup (2026-09-16, Card 2 gap 3). message_sending arrives
// with no sessionKey, so neither cronDedupCheck nor rapidFireCheck can key on
// it. A path like the image-gen 3× "The generated image is ready." at
// 2026-09-14T21:05:18/25/31Z rides announce_gate_automation_allow (breadcrumb
// match) without dedup and delivers three identical messages. Key on
// sha256(content):channel:conv:threadId with a short TTL — same-body sends to
// the same destination within the window are duplicates.
const hook4DedupSeen = new Map();
const HOOK4_DEDUP_TTL_MS = 60 * 1000;
function hook4DedupKey(channel, conv, threadId, content) {
  const h = createHash("sha256").update(String(content ?? "")).digest("hex").slice(0, 16);
  return `${channel ?? ""}:${conv ?? ""}:${threadId ?? ""}:${h}`;
}
function hook4DedupCheck(channel, conv, threadId, content, now = Date.now()) {
  const k = hook4DedupKey(channel, conv, threadId, content);
  const prev = hook4DedupSeen.get(k);
  if (prev != null && now - prev < HOOK4_DEDUP_TTL_MS) return { isDup: true, key: k, ageMs: now - prev };
  return { isDup: false, key: k, ageMs: null };
}
/** What a send IS for duplicate purposes: body, attached media, and the message it swipe-replies to. */
export function hook4DedupKeyContent({ dedupContent, mediaRefs = [], replyToId }) {
  const replyKey = String(replyToId ?? "");
  return (mediaRefs.length ? `${dedupContent}\u0000media:${mediaRefs.join("\u0000")}` : dedupContent) + (replyKey ? `\u0000reply:${replyKey}` : "");
}
function hook4DedupRecord(channel, conv, threadId, content, now = Date.now()) {
  const k = hook4DedupKey(channel, conv, threadId, content);
  hook4DedupSeen.set(k, now);
  if (hook4DedupSeen.size > 5000) {
    for (const [mk, t] of hook4DedupSeen) if (now - t > HOOK4_DEDUP_TTL_MS) hook4DedupSeen.delete(mk);
  }
  return { isDup: false, key: k, ageMs: null };
}

// ============================================================
// outbound-spam-guard
// Suppresses UNSOLICITED outbound sends. The pre-send message_sending hook was
// PROVEN dead on Alfred's real send paths (both bypass deliverOutboundPayloads),
// so enforcement moved to the two hooks that DO sit on the send path:
//   - before_tool_call: gates MCP message(action=send) tool calls (cancellable
//     via { block:true }).
//   - send-fallback deliver() (in the send-fallback extension) gates the
//     plain-text Case-A relay, importing decide() from this same engine.
// Rules + shared addressing state live in ./rules.js. dryRun logs only.
// ============================================================

// #449A (DRO 2026-11-03): the coding bridge's own bug card is a standalone post, not a swipe-reply (432A), and the owner
// often addresses it as "Forge", which this guard does not read as addressing Alfred. The bridge lists each card in process
// while it sends it (446A); a post matching one of those cards (same chat, same topic, same first line) is the bridge's
// answer to an owner request, not unsolicited. A model or payload cannot add to that list.
const BRIDGE_STANDALONE = Symbol.for("alfred.coding-bridge.standalone-sends");
const cardHead = (text) => String(text ?? "").split("\n").map((l) => l.replace(/\s+/g, " ").trim()).find(Boolean) ?? "";
const cardThread = (v) => (v == null || String(v) === "" || String(v) === "1") ? null : String(v);
export function bridgeStandaloneCard({ conv, threadId, content }) {
  const sends = globalThis[BRIDGE_STANDALONE];
  if (!(sends instanceof Set) || !sends.size) return false;
  const head = cardHead(content);
  if (!head) return false;
  for (const card of sends) {
    if (String(card?.chatId ?? "") !== String(conv ?? "")) continue;
    if (cardThread(card.threadId) !== cardThread(threadId)) continue;
    if (cardHead(card.text) === head) return true;
  }
  return false;
}

export function register(api) {
  // HOOK 1: message_received (observer). Records when an inbound ADDRESSES Alfred
  // (any of Darren's detectable triggers) so decide() treats a follow-up send as
  // "solicited". topicName lives in event.metadata (confirmed at runtime), which
  // powers the trigger-9 expense-topic check.
  api.on("message_received", (event, ctx) => {
    const channel = ctx?.channelId || event?.channel || "telegram";
    // conversationId is channel-prefixed ("telegram:-100...") on the receive side,
    // but the send side's parseTarget strips that prefix. Normalize through the
    // same parser so both sides produce an identical bare thread key.
    const conv = parseTarget(ctx?.conversationId || event?.conversationId || "").conv;
    const topicName = event?.metadata?.topicName ?? null;
    const senderId = event?.senderId ?? ctx?.senderId ?? null;
    const trigger = detectTrigger({ content: event?.content, conv, topicName, senderId });
    const recordKey = threadKey(channel, conv, event?.threadId);
    // Inbound receipt (Sami msg 2367): structured proof-of-delivery at the earliest point
    // this extension can observe an inbound. msgId + chat + thread + sender + ISO ts (logLine
    // stamps t) let us tell delivered-but-dropped from never-delivered after a silence window.
    // CAVEAT: this hook fires in dispatch, AFTER the monitor's pre-turn gates (dedupe, group/DM
    // policy, requireMention). Messages the gates drop never reach here — that layer only a core
    // patch at the channel update entry point can log. See the filter inventory report to Sami.
    logLine({
      event: "inbound_receipt", channelId: channel, conv,
      threadId: event?.threadId ?? null, senderId,
      messageId: event?.messageId ?? event?.message_id ?? event?.id ?? null,
    });
    logLine({
      event: "hook_fired", hook: "message_received", channelId: channel,
      addressed: trigger != null, trigger, conv, topicName,
      threadId: event?.threadId ?? null, recordKey: trigger ? recordKey : null,
      content70: String(event?.content ?? "").replace(/\s+/g, " ").slice(0, 70),
    });
    try { recordInboundExplicitness({ channel, conv, threadId: event?.threadId, explicit: trigger != null }); } catch { /* best effort */ }
    try {
      const cfgIn = readConfig();
      // Callback-stamp fallback (Silence #78, 2026-09-13). Inline-button
      // callback_data inbounds arrive with `addressed:false, trigger:null`,
      // so the name/mention path never opens a window and the bot's follow-up
      // reply falls to unsolicited_not_addressed. A button tap IS explicit
      // solicitation, so record it (thread-keyed) for agent_turn_prepare to
      // stamp the turn addressed with trigger:"callback".
      //   Guard (1) user-only:      senderId != null && !selfIn
      //   Guard (2) conv+thread:    stored under threadKey(channel, conv, threadId);
      //                             turnAddressedFor enforces threadKey match for
      //                             callback origin so chat A cannot authorize B.
      const isCallbackContent = String(event?.content ?? "").startsWith("callback_data:");
      const selfInEarly = Array.isArray(cfgIn.selfSenderIds) && senderId != null
        && cfgIn.selfSenderIds.map(String).includes(String(senderId));
      if (isCallbackContent && senderId != null && !selfInEarly && conv) {
        recordCallbackInbound({ channel, conv, threadId: event?.threadId, senderId });
      }
      // Pass the trigger type: a bare command must NOT open Alfred's chat window
      // (it runs in the prod bot), so decide() distinguishes it from a name address.
      // senderId stamps the window's addresser so rule g can keep it open only for
      // the same person continuing the exchange.
      if (trigger) recordInbound({ channel, conv, threadId: event?.threadId, trigger, senderId });
      // Owner-addressed window (Sami msg 2364): an owner's NAME mention opens a conv-level
      // window so the follow-up send is solicited even when the threadKey split hides the
      // normal thread-keyed window. Only "name" (a genuine address) counts here — a bare
      // command/expense-topic/dm must NOT grant an owner chat window. The authoritative
      // @mention (wasMentioned) is handled in inbound_claim below.
      if (trigger === "name" && isOwnerSender(cfgIn, senderId)) {
        recordOwnerAddressed({ channel, conv, senderId, via: "name" });
      }
      // Rule g free half: record THIS inbound as the thread's latest, addressed or
      // not, so a follow-up solicited send can be judged against it. wasMentioned is
      // not on message_received, so use the name/command/dm/expense trigger here; the
      // inbound_claim hook below upgrades it with the authoritative mention signal.
      // Synced/self stamp (Sami msg 2273): mark this inbound as Alfred's OWN bridged
      // traffic when it carries the ⭑ WA-sync marker (a relayed guest line round-trips as
      // an inbound) or is authored by a self account, so the window-refresh guard can
      // reject it as a non-participant. cfg read at top of try so selfSenderIds is available.
      const syncedIn = hasSyncSignal(event?.content);
      const senderE164 = event?.metadata?.senderE164 ?? event?.senderE164 ?? null;
      const ownerBridgeIn = syncedIn && isOwnerBridgeSender(cfgIn, senderE164);
      const selfIn = Array.isArray(cfgIn.selfSenderIds) && senderId != null
        && cfgIn.selfSenderIds.map(String).includes(String(senderId));
      const syntheticIn = looksLikeMirroredHelperInbound(event?.content);
      recordInboundState({ channel, conv, threadId: event?.threadId, addressed: trigger != null || ownerBridgeIn, senderId, synced: syncedIn, self: selfIn, synthetic: syntheticIn });
      // Learn threadId->title so the send path can resolve topic allowlists.
      if (topicName) recordTopicName({ channel, conv, threadId: event?.threadId }, topicName);
      // Rule (e): mark the thread guest-synced if this inbound carries the ⭑ marker,
      // so a later NON-reply send into it is judged an initiate-into-bridge intrusion.
      if (hasGuestSyncMarker(event?.content)) recordSyncedThread({ channel, conv, threadId: event?.threadId });
      // Rule-8 parent map: remember this inbound's ⭑ marker + addressed state so a
      // later reply-quote to it (p.replyTo) can be judged a guest-sync intrusion.
      // isCommand marks a command parent so a quote-reply to it is not "solicited".
      const messageId = event?.messageId ?? event?.message_id ?? event?.id ?? null;
      const cfg = cfgIn;
      recordInboundMessage(
        { channel, conv, messageId },
        {
          hasStar: hasGuestSyncMarker(event?.content),
          addressed: isAddressedToAlfred(event?.content, cfg, senderId) || ownerBridgeIn,
          isCommand: isCommand(event?.content, cfg),
          synthetic: syntheticIn,
          ownerBridge: ownerBridgeIn,
        },
      );
      // Reply-to-Alfred re-address (Sami msg 2194): a bare reply to one of Alfred's own
      // messages carries no name/@mention, so trigger is null and no window opens — the
      // Airwallex silence. Detect it here and (when enforced) open a FRESH addressed
      // window so the follow-up send is judged solicited regardless of prior TTL expiry.
      // Reply metadata lives only in event.metadata; the exact key varies, so read a few
      // candidates and log mdKeys/ids so a real reply row confirms the field + self-id
      // before we flip the leniency. Shadow default: detect + log, never opens.
      const md = event?.metadata || {};
      const replyToId = md.replyToId ?? md.replyToMessageId ?? md.reply_to_id ?? event?.replyToId ?? null;
      const replyToSenderId = md.replyToSenderId ?? md.replyToSender ?? md.reply_to_sender ?? null;
      // TEMP diagnostic (Sami msg 2287): positively confirm the received-event shape — does
      // ANY inbound carry reply metadata? Logs only KEY NAMES (never content/PII). Self-
      // expires so it cannot leave debug noise if the session dies; remove once we have rows.
      if (Date.now() < Date.parse("2026-07-17T23:30:00Z")) {
        logLine({
          event: "inbound_event_probe", via: "message_received",
          channel, conv, threadId: event?.threadId ?? null,
          eventKeys: Object.keys(event || {}), metadataKeys: Object.keys(md),
          hasReplyToId: replyToId != null, hasReplyToSenderId: replyToSenderId != null,
        });
      }
      // FSC trigger (Fio 2026-10-12): an owner instruction containing "FSC" opens an FSC
      // window for this conv; Alfred's initiates during it stamp originated threads.
      if (isOwnerSender(cfgIn, senderId) && /\bFSC\b/i.test(String(event?.content ?? ""))) {
        recordFscTrigger({ channel, conv, senderId });
        logLine({ event: "fsc_trigger", channel, conv, threadId: event?.threadId ?? null, senderId });
      }
      if (ownerBridgeIn && trigger == null) {
        recordInbound({ channel, conv, threadId: event?.threadId, trigger: "owner_bridge", senderId });
        if (isOwnerSender(cfgIn, senderId)) recordOwnerAddressed({ channel, conv, senderId, via: "owner_bridge" });
        logLine({
          event: "owner_bridge_inbound_detect", via: "message_received", channel, conv,
          threadId: event?.threadId ?? null, senderId, senderE164,
        });
      }
      if (replyToId != null || replyToSenderId != null) {
        const rts = replyTargetsSelf({ channel, conv, replyToId, replyToSenderId }, cfg);
        const willOpen = rts.isSelf && cfg.replyToSelfOpensWindow === true && trigger == null;
        logLine({
          event: rts.isSelf ? "replytoself_detect" : "reply_meta_probe", via: "message_received",
          channel, conv, threadId: event?.threadId ?? null,
          replyToId: replyToId ?? null, replyToSenderId: replyToSenderId ?? null,
          detectVia: rts.via, alreadyAddressed: trigger != null, willOpen,
          shadow: cfg.replyToSelfOpensWindow !== true, mdKeys: Object.keys(md),
        });
        if (willOpen) recordInbound({ channel, conv, threadId: event?.threadId, trigger: "reply", senderId });
        // Parent-map re-stamp: replyQuoteQualifies() reads parent.addressed to auto-allow a
        // quote-reply to this same message later. The earlier recordInboundMessage above only
        // sets addressed when the CONTENT contained a name/@mention, so a bare reply-to-Alfred
        // never marked its own row addressed and a follow-up quote failed the qualifier after
        // the addressed-window TTL. Monotonic-OR merge (rules.js:722-730) makes re-stamping
        // safe: it can only turn addressed on, never off, and it noops on non-self replies.
        if (rts.isSelf && messageId != null && messageId !== "") {
          recordInboundMessage({ channel, conv, messageId }, { addressed: true });
        }
        // Owner-addressed window (Sami msg 2364): a DIRECT reply to Alfred from an owner is
        // a genuine address. Unlike replyToSelfOpensWindow (which is shadow and governs the
        // thread-keyed window), the owner window is its own conv-level store gated by
        // ownerAddressedShadowMode, so open it whenever an owner replies to Alfred's own msg.
        if (rts.isSelf && isOwnerSender(cfg, senderId)) {
          recordOwnerAddressed({ channel, conv, senderId, via: "reply" });
        }
      }
    } catch (e) {
      logLine({ event: "error", via: "message_received", error: String(e?.message || e) });
    }
    return; // never claim
  });

  // Observe before a claiming bridge takes the turn. Grant only the exact native
  // source parent; all outbound content, guest, duplicate and rate guards still run.
  api.on("reply_dispatch", (event) => {
    try {
      const proof = nativeOwnerRequestDispatch(event);
      if (!proof) return;
      recordInboundMessage(proof, { addressed: true, ownerRequest: proof.ownerRequest });
      logLine({ event: "owner_codex_alias_parent", via: "reply_dispatch", ...proof });
    } catch (error) {
      logLine({ event: "error", via: "owner_codex_alias_parent", error: String(error?.message || error) });
    }
  }, { priority: 1000 });

  // HOOK 1b: inbound_claim (observer). This is the ONLY plugin hook that exposes the
  // gateway-computed wasMentioned signal (message_received does not). Rule g free half
  // uses it as the authoritative "did this inbound address Alfred" to upgrade the
  // thread's latest-inbound state recorded above. Never claims.
  api.on("inbound_claim", (event, ctx) => {
    try {
      const channel = ctx?.channelId || event?.channel || "telegram";
      const conv = parseTarget(ctx?.conversationId || event?.conversationId || "").conv;
      const senderId = event?.senderId ?? ctx?.senderId ?? null;
      const addressed = event?.wasMentioned === true;
      // Synced/self stamp (Sami msg 2273): inbound_claim usually lacks content, so ⭑ may
      // not be visible here; the sticky-OR in recordInboundState preserves a stamp already
      // set by message_received for this same message. Still pass what we can resolve.
      const cfgC = readConfig();
      const syncedC = hasSyncSignal(event?.content);
      const selfC = Array.isArray(cfgC.selfSenderIds) && senderId != null
        && cfgC.selfSenderIds.map(String).includes(String(senderId));
      recordInboundState({ channel, conv, threadId: event?.threadId, addressed, senderId, synced: syncedC, self: selfC });
      // Fix (2026-07-13, Sami msg 2029 send-path @mention capture defect): inbound_claim
      // carries the gateway's AUTHORITATIVE wasMentioned. message_received only opens the
      // solicited window (recordInbound -> lastAddressed, which decide() reads to allow a
      // follow-up send) when the message CONTENT contains a literal name/command trigger.
      // So a real @mention whose body lacks the word "alfred" NEVER opened the window and
      // the follow-up send was falsely blocked unsolicited_not_addressed — the false-block
      // that tempted the cron-announce bypass. Stamp the window from the authoritative
      // mention here. trigger "mention" is a genuine address (NOT a bare command), so
      // decide()'s window path (rules.js) treats the follow-up as solicited.
      if (addressed) recordInbound({ channel, conv, threadId: event?.threadId, trigger: "mention", senderId });
      // Owner-addressed window (Sami msg 2364): the authoritative @mention. If the mentioner
      // is an owner, open the conv-level window so the follow-up send stays solicited across
      // the threadKey split (inbound thr=null vs send thr=1).
      if (addressed && isOwnerSender(cfgC, senderId)) {
        recordOwnerAddressed({ channel, conv, senderId, via: "mention" });
      }
      logLine({
        event: "hook_fired", hook: "inbound_claim", channelId: channel, conv,
        threadId: event?.threadId ?? null, wasMentioned: addressed, senderId,
        openedWindow: addressed,
      });
    } catch (e) {
      logLine({ event: "error", via: "inbound_claim", error: String(e?.message || e) });
    }
    return; // never claim
  });

  // HOOK 1c: message_sent (observer, best-effort self-parent capture). Records the id
  // of a message ALFRED sent so a later quote-reply TO it resolves as self-quote. NOTE
  // this hook only fires for the send-fallback RELAY path, NOT for MCP message-tool
  // sends (those emit before_tool_call, which is pre-send and has no id, and no paired
  // after_tool_call reaches this plugin). So self-capture is PARTIAL. That is fine: the
  // reply-quote-scope rule keys off RECEIVED parents, and legit self-threading during
  // an exchange still rides the open addresser window; self-capture only spares an
  // out-of-window self-reply, which is the rarer case.
  api.on("message_sent", (event, ctx) => {
    try {
      if (event?.success === false) return; // a failed send has no durable id
      const messageId = event?.messageId ?? null;
      if (messageId == null) return;
      const channel = ctx?.channelId || event?.channel || "telegram";
      const conv = parseTarget(event?.to || ctx?.conversationId || "").conv;
      // Synced/self guard (Sami msg 2273): the send-fallback RELAY path also emits here for
      // a WA guest line bridged INTO Telegram from Alfred's account. That is NOT Alfred's
      // own message — stamp its parent record as a ⭑ guest line (hasStar) so a later reply
      // to it is judged guest-bridge, not self. Only a genuine (non-⭑) Alfred send is self.
      const sentContent = event?.content ?? event?.text ?? event?.message ?? "";
      const sentStar = hasGuestSyncMarker(sentContent);
      // Admission is not delivery. Only a confirmed send in the exact originating
      // run can suppress that run's later recap. Missing ownership never arms it.
      const sessionKey = event?.sessionKey ?? ctx?.sessionKey;
      const runId = event?.runId ?? ctx?.runId;
      const source = parseSessionKey(sessionKey);
      if (!sentStar && event?.success === true && source?.conv === conv) {
        noteToolSend({ channel, conv, threadId: source.threadId, sessionKey, runId,
          messageId: String(messageId), confirmed: true });
      }
      if (sentStar) recordInboundMessage({ channel, conv, messageId }, { hasStar: true });
      else recordSelfMessage({ channel, conv, messageId });
      logLine({ event: "hook_fired", hook: "message_sent", channelId: channel, conv, messageId, sentStar });
    } catch (e) {
      logLine({ event: "error", via: "message_sent", error: String(e?.message || e) });
    }
    return; // never mutate
  });

  // HOOK: agent_turn_prepare carries ctx.trigger (user | cron | heartbeat) and
  // ctx.sessionKey. before_tool_call's ToolContext does NOT expose trigger, so
  // this is the only place to mark a turn as automation-originated (trigger-6).
  // We record the SESSIONKEY (not runId — runId is null on the send path); the
  // send gate below matches the same sessionKey back.
  api.on("agent_turn_prepare", (event, ctx) => {
    try {
      const trigger = ctx?.trigger ?? null;
      const cfg = readConfig();
      const isAuto = cfg.automationTriggers.includes(String(trigger));
      if (isAuto && ctx?.sessionKey) recordAutomationSession(ctx.sessionKey);
      // Announce-gate v2 (Sami msg 2036): the sessionKey-based automation match above
      // is invisible to the message_sending hook (no sessionKey there). Drop a coarse,
      // time-stamped breadcrumb so that hook can recognize this automation turn's own
      // cron/direct delivery as legit within announceBreadcrumbTtlMs.
      if (isAuto) recordAutomationBreadcrumb();
      // Rule (c): a fresh turn starts with zero sends. Reset the per-turn send count
      // so the rapid-fire gate counts only THIS turn's sends.
      if (ctx?.sessionKey) resetTurnSends(ctx.sessionKey);
      // Silence #77 (2026-09-10): stamp this turn as addressed-opened if the
      // session's thread has a fresh addressed record. The stamp lets the outbound
      // gate (decide, in rules.js) allow the reply even when its own thread-key
      // lookup misses (message_sending HOOK 4 arrives with threadId=null and its
      // threadKey collapses to "channel:conv:", while the addressed record is under
      // "channel:conv:1"). Always clear the prior stamp first — a new turn on the
      // same sessionKey supersedes an abandoned one, so a stale stamp from a turn
      // that never called agent_end (msg 1732's pattern) cannot leak into an
      // unrelated follow-up. Fresh stamp only if the address landed within 60s
      // (turn-prepare typically fires ~300ms after message_received; 60s gives
      // sizeable slack without letting an idle-window address count).
      let turnAddressedStamped = false;
      if (ctx?.sessionKey) {
        clearTurnAddressed(ctx.sessionKey);
        const parsed = parseSessionKey(ctx.sessionKey);
        if (parsed?.conv) {
          const la = lookupAddressed(parsed.channel, parsed.conv, parsed.threadId);
          const openedByAddressed = la != null && (Date.now() - la.t) <= 60_000
            && (la.trigger === "name" || la.trigger === "mention" || la.trigger === "reply");
          if (openedByAddressed) {
            stampTurnAddressed({
              sessionKey: ctx.sessionKey, runId: ctx?.runId,
              channel: parsed.channel, conv: parsed.conv, threadId: parsed.threadId,
              senderId: la.senderId,
            });
            turnAddressedStamped = true;
            logLine({
              event: "turn_addressed_stamp", sessionKey: ctx.sessionKey,
              runId: ctx?.runId ?? null, threadKey: la.key,
              trigger: la.trigger, addressedAgeMs: Date.now() - la.t,
            });
          } else {
            // Silence #78 (2026-09-13): fallback for callback-driven turns. The
            // triggering inbound was an inline-button callback (message_received
            // recorded it via recordCallbackInbound; detectTrigger returned null
            // so lastAddressed was not written and the primary path missed).
            // Same scope (parsed session's channel+conv+threadId); origin flag
            // "callback" tightens turnAddressedFor to require a threadKey match.
            const cb = lookupCallbackInbound({ channel: parsed.channel, conv: parsed.conv, threadId: parsed.threadId });
            if (cb != null) {
              stampTurnAddressed({
                sessionKey: ctx.sessionKey, runId: ctx?.runId,
                channel: parsed.channel, conv: parsed.conv, threadId: parsed.threadId,
                origin: "callback", senderId: cb.senderId,
              });
              turnAddressedStamped = true;
              logLine({
                event: "turn_addressed_stamp", sessionKey: ctx.sessionKey,
                runId: ctx?.runId ?? null, threadKey: cb.threadKey,
                trigger: "callback", addressedAgeMs: Date.now() - cb.t,
              });
            }
          }
        }
      }
      logLine({
        event: "turn_prepare", trigger, isAutomation: isAuto,
        runId: ctx?.runId ?? null, sessionKey: ctx?.sessionKey ?? null,
        channelId: ctx?.channelId ?? null, turnAddressed: turnAddressedStamped,
      });
    } catch (e) {
      logLine({ event: "error", via: "agent_turn_prepare", error: String(e?.message || e) });
    }
    return; // never mutate the turn
  });

  // HOOK 2: before_tool_call (pre-send gate for MCP message sends).
  // CRITICAL: the gateway runs before_tool_call fail-closed, so a throw would
  // block the tool. Every path is wrapped to return void (allow) on any error.
  api.on("before_tool_call", (event, ctx) => {
    try {
      const p = event?.params || {};
      const tn = String(event?.toolName || "").toLowerCase();
      const topicName = p.topicName || p.threadName || null;
      // Probe EVERY tool call: confirms firing + captures the real tool name.
      logLine({
        event: "hook_fired", hook: "before_tool_call", toolName: event?.toolName,
        action: p.action, hasTarget: !!p.target, paramKeys: Object.keys(p),
      });
      if (ctx?.cronScript && tn.includes("message") && p.action !== "send") return { block: true, blockReason: "outbound-spam-guard: strategy_script_action_mismatch" };
      if (!tn.includes("message") || p.action !== "send") return; // not a chat send: allow
      const { channel, conv } = parseTarget(p.target);
      // sessionKey links this send to its turn: a cron/heartbeat turn (trigger-6)
      // recorded in agent_turn_prepare carries the SAME sessionKey here, resolving
      // to allow:"automation". runId is null on this hook, so it cannot be used.
      const sessionKey = ctx?.sessionKey ?? null;
      const runId = event?.runId ?? ctx?.runId ?? null;
      // A quote-reply send is Alfred answering that specific message = solicited,
      // UNLESS the parent was guest-sync bridge traffic (rule 8, checked in decide).
      const replyTo = p.replyTo ?? p.reply_to ?? null;
      const isReply = replyTo != null;
      const quoteText = p.quoteText ?? null;
      // Resolve topic title from the inbound-built cache when the send omits it.
      const resolvedTopic = topicName || lookupTopicName(channel, conv, p.threadId);
      // msg-10632 fix (2026-09-22): who opened THIS run, for decide()'s owner-addressed
      // gate (currentSenderIsOwner). Resolved via the same turn-stamp sessionKey/runId
      // match turnAddressedFor already does for solicited_turn_addressed below — not a
      // conv-level "last sender" map, so a concurrent run on another thread/session in
      // the same conv can't donate its sender here.
      const turnSender = turnAddressedFor({ sessionKey, runId, channel, conv, threadId: p.threadId });
      // Admission checks do not imply transport. The authenticated message_sending
      // gate owns the cron reservation, so a rejected manual send cannot poison
      // the scheduler's final delivery of the same body.
      const scriptProof = validatedCronScriptTool(event, ctx);
      if (ctx?.cronScript && !scriptProof) return { block: true, blockReason: "outbound-spam-guard: strategy_script_scope_mismatch" };
      const boundPayload = scriptProof ? validateCronScriptPayload(scriptProof, describeManualParams(p)) : null;
      if (scriptProof && !boundPayload) return { block: true, blockReason: "outbound-spam-guard: strategy_script_payload_invalid" };
      const d = decide({ channel, conv, threadId: p.threadId, content: boundPayload?.dedupContent ?? p.message, verifiedAutomation: Boolean(scriptProof), sessionKey, runId, topicName: resolvedTopic, isReply, replyTo, quoteText, senderId: turnSender?.senderId ?? null, deferCronDedup: true });
      logLine({
        event: d.allow ? "allow" : "suppressed", via: "before_tool_call", reason: d.reason,
        toolName: event?.toolName, channel, conv, threadId: p.threadId ?? null,
        topicName: resolvedTopic, isReply, sessionKey,
        preview: String(p.message || "").replace(/\s+/g, " ").slice(0, 140), dryRun: d.dryRun,
      });
      if (!d.allow && !d.dryRun) return { block: true, blockReason: "outbound-spam-guard: " + d.reason };
      // Alfred-originated thread stamp (Fio 2026-10-12): an allowed NON-reply send into a
      // topic, from a run an owner opened, means Alfred started that conversation.
      if (d.allow && !isReply && p.threadId != null && p.threadId !== "" && isOwnerSender(readConfig(), turnSender?.senderId)) {
        if (recordOriginatedThread({ channel, conv, threadId: p.threadId, by: turnSender.senderId })) {
          logLine({ event: "originated_thread_stamp", channel, conv, threadId: p.threadId, by: turnSender.senderId });
        }
      }
      issueManualPreflight({ event, ctx, decision: d, isAutomation: Boolean(scriptProof) || isAutomationSession(sessionKey), cronDedupReserved: false });
      // Cross-worker gap (Fiorella topic 793, 2026-11-07): this hook authenticated an
      // owner who opened THIS run (turnSender) and allowed the send as owner-addressed,
      // but message_sending runs in a worker without the sessionKey/turn stamp and
      // re-judges the identical payload as unsolicited → cancel. Mint a single-use,
      // content+anchor-bound receipt carrying this authenticated verdict so the sending
      // gate can honor the owner authorization already proved here. Interactive sends
      // only (never automation, which rides its own core-owned provenance).
      if (!scriptProof && !isAutomationSession(sessionKey)
          && d.allow && d.reason === OWNER_PREFLIGHT_REASON
          && isOwnerSender(readConfig(), turnSender?.senderId)) {
        const issued = issueOwnerSendPreflight({
          channel, conv, content: p.message, replyTo, threadId: p.threadId,
          accountId: ctx?.accountId ?? null, ownerSenderId: turnSender.senderId, decision: d,
        });
        if (issued) logLine({ event: "owner_send_preflight_issued", via: "before_tool_call", channel, conv, threadId: p.threadId ?? null, replyTo: replyTo ?? null, by: turnSender.senderId });
      }
      return;
    } catch (e) {
      logLine({ event: "error", via: "before_tool_call", error: String(e?.message || e) });
      return; // FAIL-OPEN: never block a send on a guard bug
    }
  });

  // HOOK 3: before_tool_call RAPID-FIRE gate (rule c). Run AFTER all ordinary
  // before-tool content gates, regardless of plugin registration order. The host
  // stops at the first block, so a rejected draft never reserves a send here and
  // a corrected draft can retry. This remains a conservative pre-send reservation:
  // a downstream transport error or unknown outcome still consumes the slot.
  // Shadow logs the would-block but allows; enforce blocks the extra send.
  // FAIL-OPEN: any error returns void (allow).
  api.on("before_tool_call", (event, ctx) => {
    try {
      const p = event?.params || {};
      const tn = String(event?.toolName || "").toLowerCase();
      if (!tn.includes("message") || p.action !== "send") return; // not a chat send
      const sessionKey = ctx?.sessionKey ?? null;
      if (!sessionKey) return; // cannot track turn without a key: never block
      const cfg = readConfig();
      const replyTo = p.replyTo ?? p.reply_to ?? null;
      const runId = event?.runId ?? ctx?.runId ?? null;
      const toolCallId = event?.toolCallId ?? ctx?.toolCallId ?? null;
      const r = rapidFireCheck({ sessionKey, replyTo, runId, toolCallId, params: p }, cfg);
      if (r.count <= 1) return; // first send of the turn: always fine
      const { channel, conv } = parseTarget(p.target);
      const preview = String(p.message || "").replace(/\s+/g, " ").slice(0, 100);
      // Distinct-reply exemption (Sami msg 2215): a reply-quote to a not-yet-replied
      // parent, within the cap, may pass rapid-fire. Shadow-first: default logs only.
      if (r.exempt) {
        const exemptShadow = cfg.rapidFireExemptShadowMode !== false; // default true = shadow
        logLine({
          event: exemptShadow ? "rapidfire_exempt_detect" : "rapidfire_exempt_allow", via: "before_tool_call",
          count: r.count, reason: r.reason, runId, toolCallId, replyTo: replyTo ?? null, channel, conv,
          threadId: p.threadId ?? null, sessionKey, preview, shadow: exemptShadow,
        });
        if (!exemptShadow) return; // enforce: allow the exempt send
        // shadow: fall through to the normal rapid-fire path (no verdict change yet)
      }
      const shadow = cfg.rapidFireShadowMode !== false; // default: shadow ON
      logLine({
        event: shadow ? "rapidfire_detect" : "rapidfire_block", via: "before_tool_call",
        count: r.count, reason: r.reason, runId, toolCallId, replyTo: replyTo ?? null, channel, conv,
        threadId: p.threadId ?? null, sessionKey, preview, shadow,
      });
      if (shadow) return; // shadow: log only, allow the extra send
      return { block: true, blockReason: "outbound-spam-guard: rapid_fire (send #" + r.count + " this turn)" };
    } catch (e) {
      logLine({ event: "error", via: "before_tool_call_rapidfire", error: String(e?.message || e) });
      return; // FAIL-OPEN
    }
  }, { priority: -1000 });

  // HOOK 4: message_sending — gate the cron-announce / direct-cron-delivery hole
  // (Sami msg 2029). deliverOutboundPayloads runs this hook and honors { cancel:true }.
  // The MCP send path bypasses deliverOutboundPayloads (already gated at before_tool_call)
  // and the send-fallback relay uses adapter.sendText directly (already gated in its own
  // agent_end), so this hook fires ONLY for the previously-UNGATED cron-announce / direct
  // delivery — the exact channel a one-shot `--announce` cron used to bypass a block.
  //
  // v2 (Sami msg 2036, extension-only, NO core edits): the event carries no sessionKey,
  // so we cannot call isAutomationSession() here. Instead agent_turn_prepare drops a
  // time-stamped automation breadcrumb; a delivery within announceBreadcrumbTtlMs is a
  // legit cron/heartbeat send -> allow with reason "automation" (one policy: crons pass,
  // everything else is judged by decide()). KNOWN staleness edge (Sami watches it): a
  // non-cron send inside the TTL is mislabeled automation — logged with breadcrumbAgeMs
  // so it's auditable in shadow. SHADOW-first (announceGateShadowMode): never cancels,
  // only logs the would-verdict. probe=shadow keeps the shared rate cap untouched.
  // FAIL-OPEN on any error: never cancel a send on a guard bug.
  // DRO 2026-11-01 ("ensure that error never comes again"): core's "couldn't produce or deliver a reply" notice is false
  // when the answer was written into the owner's comment. The bridge owns that proof; ask it before rewriting the notice
  // into a plain line, so a false notice is dropped instead of shown in any form.
  api.on("message_sending", (event, ctx) => {
    const answered = globalThis[Symbol.for("alfred.coding-bridge.answered-run")];
    const text = String(event?.content ?? "");
    if (typeof answered !== "function" || !/couldn['’]t produce or deliver a reply/.test(text)) return guardSending(event, ctx);
    const chatId = parseTarget(event?.to || ctx?.conversationId || "").conv;
    return Promise.resolve(answered({ content: text, chatId, accountId: String(ctx?.accountId ?? "default") }))
      .catch(() => false)
      .then(yes => {
        if (!yes) return guardSending(event, ctx);
        logLine({ event: "false_no_reply_notice_dropped", via: "message_sending", conv: chatId });
        return { cancel: true };
      });
  });
  function guardSending(event, ctx) {
    // This authenticated scheduled identity opted into a strict script contract.
    // A failed receipt must never fall through to ordinary chat allowlists.
    const requiresScriptPreflight = requiresCronScriptPreflight(ctx?.cronDelivery);
    try {
      const cfg = readConfig();
      if (!cfg.enabled) return requiresScriptPreflight ? { cancel: true } : undefined;
      const channel = ctx?.channelId || event?.metadata?.channel || "telegram";
      if (cfg.onlyChannels.length && !cfg.onlyChannels.includes(channel)) return requiresScriptPreflight ? { cancel: true } : undefined; // not our channel: allow
      // parseTarget now recovers the forum-topic id (Sami msg 2599). This hook used to
      // pass threadId:undefined, so decide()'s threadKey was topic-less
      // (telegram:-100...:) and could never match the store/allowlist key (...:81) —
      // topic sends only limped through on the conv-level owner window. Route the topic
      // back in through the same parse chokepoint every caller uses; no local key build.
      const parsedTarget = parseTarget(event?.to || ctx?.conversationId || "");
      const conv = parsedTarget.conv;
      const threadId = event?.threadId ?? event?.metadata?.threadId ?? parsedTarget.threadId;
      let content = event?.content ?? "";
      const rawContent = content;
      const shadow = cfg.announceGateShadowMode !== false;
      // 11h: the raw compaction crash becomes the approved plain reason on the same reply, once per send.
      // 2b/2c: core failure/empty notices become the owner-approved plain lines the same way.
      const crash = crashReasonFor(content) ?? failureNoticeRewrite(content);
      if (crash) content = crash;
      // #309A: owners can't read Telegram message/topic/group IDs; drop them from prose (links keep theirs).
      // Never on scheduled/script deliveries, whose exact payload is bound by provenance.
      let idRewrite = null, linkRewrite = false;
      if (!crash && channel === "telegram" && !ctx?.cronDelivery && cfg.bareIdRewrite !== false) {
        const stripped = stripBareTelegramIds(content);
        if (stripped !== content) { idRewrite = stripped; content = stripped; }
      }
      // #416A: every link is a word and a mentioned ticket carries its link (rule in the coding bridge's hyperlinks.mjs).
      // Text sends only: a media caption keeps its exact payload. Off-switch: hyperlinkRewrite:false.
      const hasAttachment = [event?.metadata?.mediaUrls, event?.mediaUrls, event?.metadata?.mediaUrl, event?.mediaUrl, event?.media, event?.file].flat().some(Boolean);
      if (!crash && channel === "telegram" && !ctx?.cronDelivery && !hasAttachment && cfg.hyperlinkRewrite !== false) {
        const linked = hyperlinkOutbound(content, { chatId: conv });
        if (linked !== content) { idRewrite = linked; linkRewrite = true; content = linked; }
      }
      // A wording change carries no authority. Run every normal policy, provenance,
      // preflight and duplicate check before returning the approved replacement.
      const admittedContent = () => {
        if (!crash && !idRewrite) return;
        logLine({ event: crash ? "crash_reason_rewrite" : linkRewrite ? "hyperlink_rewrite" : "bare_id_rewrite", via: "message_sending", channel, conv, threadId });
        return { content: crash ?? idRewrite };
      };
      const preview = String(content).replace(/\s+/g, " ").slice(0, 140);

      // Content-hash dedup runs FIRST — before the isAutomation breadcrumb
      // early-return below. Same body to same destination inside HOOK4_DEDUP_TTL_MS
      // is the image-gen 3x class (no sessionKey to key on). Enforcement follows
      // announceGateShadowMode (currently false = enforce).
      let boundPayload;
      if (ctx?.cronDelivery?.kind === "cron-manual-v1" && ctx.cronPayloadJson) {
        try { boundPayload = describeManualPayload(JSON.parse(ctx.cronPayloadJson)); } catch { /* Final admission remains fail-closed. */ }
      }
      const dedupContent = boundPayload?.rich ? boundPayload.dedupContent : ownerQueueCardDedupContent({
        channel, conv, threadId, content, accountId: ctx?.accountId,
        replyToId: event?.metadata?.replyToId ?? event?.metadata?.replyToMessageId ?? event?.metadata?.reply_to_id ?? event?.replyToId
      });
      // Attached media is part of what a send is: the photos that follow their own text are not a repeat of that text
      // (DRO 2026-11-01, Flowers group -1001951789044: tree photos blocked as a duplicate of the caption sent 5 s earlier).
      const mediaRefs = [event?.metadata?.mediaUrls, event?.mediaUrls, event?.metadata?.mediaUrl, event?.mediaUrl, event?.media, event?.file]
        .flat().filter(Boolean).map(m => typeof m === "string" ? m : (m.url ?? m.path ?? m.fileId ?? JSON.stringify(m)));
      // A swipe-reply is part of what a send is too (DRO 2026-11-05, Banking Web 796–800): the loose-post guard cancels an
      // unquoted group post and re-sends the same text quoting its message; that quoted copy is the rescue, not a repeat.
      // 26 of 27 rescues on 2026-11-05/06 were blocked here as duplicates and those answers were lost.
      const dedupKeyContent = hook4DedupKeyContent({ dedupContent, mediaRefs,
        replyToId: event?.metadata?.replyToId ?? event?.metadata?.replyToMessageId ?? event?.metadata?.reply_to_id ?? event?.replyToId });
      const h4 = hook4DedupCheck(channel, conv, threadId, dedupKeyContent);
      // Reserve only once this guard admits transport. Unknown network outcomes
      // retain the conservative reservation; a policy denial reserves nothing.
      const reserveBody = () => hook4DedupRecord(channel, conv, threadId, dedupKeyContent);
      if (h4.isDup) {
        logLine({
          event: shadow ? "hook4_dedup_detect" : "hook4_dedup_block",
          via: "message_sending", channel, conv, threadId: threadId ?? null,
          ageMs: h4.ageMs, preview, shadow,
        });
        if (!shadow) return { cancel: true };
      }

      // Observe the legacy breadcrumb only for diagnostics. It cannot authorize
      // any send. Core-owned exact cron provenance supplies automation authority.
      const crumbAge = automationBreadcrumbAge();
      let manualProofFailure;
      const manualProof = consumeManualPreflight(event, ctx, reason => { manualProofFailure = reason; });
      if (manualProof) {
        const d = decide({ ...manualProof, content: manualProof.content ?? content, probe: shadow });
        logLine({ event: d.allow ? "manual_cron_handoff_allow" : "manual_cron_handoff_block",
          via: "message_sending", reason: d.reason, channel, conv, threadId, shadow });
        if (!d.allow && !d.dryRun && !shadow) return { cancel: true };
        reserveBody();
        return admittedContent();
      }
      if (requiresScriptPreflight) {
        logLine({ event: "script_preflight_block", via: "message_sending", channel, conv,
          threadId: threadId ?? null, manualProofFailure: manualProofFailure ?? "proof_invalid" });
        return { cancel: true };
      }
      const cronProof = validatedCronProvenance(event, ctx);
      if (cronProof) {
        const d = decide({ ...cronProof, content, isReply: false, probe: shadow });
        logLine({
          event: d.allow ? "announce_gate_cron_allow" : (shadow ? "announce_gate_detect" : "announce_gate_block"),
          via: "message_sending", reason: d.reason, ...cronProof,
          preview, shadow, dryRun: d.dryRun,
        });
        if (!d.allow && !d.dryRun && !shadow) return { cancel: true };
        reserveBody();
        return admittedContent();
      }

      // #309A: core's empty-answer notice after a deliberate silence in an unaddressed group turn.
      if (String(conv).startsWith("-") && isFailureOrEmptyNotice(rawContent) && latestInboundUnaddressed({ channel, conv, threadId })) {
        const eaShadow = cfg.emptyAnswerNoticeShadowMode === true;
        logLine({ event: eaShadow ? "empty_answer_notice_detect" : "empty_answer_notice_block",
          via: "message_sending", channel, conv, threadId: threadId ?? null, preview, shadow: eaShadow });
        if (!eaShadow) return { cancel: true };
      }

      // #104A: a short self-action recap ("Posted inside X.") right after this chat
      // got a message-tool send is the tool-less finalization echoing that send.
      // Shadow only when postSendNarrationShadowMode is explicitly true.
      const toolSend = recentToolSend({ channel, conv, threadId,
        sessionKey: ctx?.sessionKey, runId: ctx?.runId });
      if (toolSend && looksLikePostSendNarration(content)) {
        const pnShadow = cfg.postSendNarrationShadowMode === true;
        logLine({
          event: pnShadow ? "post_send_narration_detect" : "post_send_narration_block",
          via: "message_sending", channel, conv, threadId: threadId ?? null,
          toolSendAgeMs: toolSend.ageMs, toolSendThreadId: toolSend.threadId, preview, shadow: pnShadow,
        });
        if (!pnShadow) return { cancel: true };
      }

      // message_sending arrives without sessionKey/runId (Sami msg 2036 note above);
      // decide()'s turn_addressed backup falls back to a threadKey match to catch the
      // Silence #77 case where event.to is the bare chat id (threadId=null) and the
      // thread-key lookup misses the ":1"-keyed addressed record.
      // msg-10632 fix (2026-09-22): same threadKey-fallback match (no sessionKey/runId
      // here either) resolves the sender who opened the run this send belongs to, for
      // decide()'s owner-addressed gate. Per-run/per-thread, not a conv-level "last
      // sender" map, so a concurrent run on another thread can't donate its sender.
      const turnSender = turnAddressedFor({ sessionKey: null, runId: null, channel, conv, threadId });

      // BHC 14:57/14:59 fix (Fix A, 2026-09-22): also extract reply metadata from
      // event.metadata and pass isReply/replyTo/quoteText into decide(). Without
      // these, decide() skips its entire reply branch (rules.js:1380) and falls
      // through to Rule (e) guest_sync_initiate — which is what blocked Alfred's
      // three legitimate replies to owner msg 2384 in BHC. Extraction mirrors the
      // message_received hook at index.js:150-152 exactly, so field-name coverage
      // is identical on the receive and send sides.
      const md_ms = event?.metadata || {};
      const replyToId = md_ms.replyToId ?? md_ms.replyToMessageId ?? md_ms.reply_to_id ?? event?.replyToId ?? null;
      const quoteText = md_ms.replyToBody ?? md_ms.replyToText ?? md_ms.reply_to_text ?? event?.replyToBody ?? null;
      const isReply = replyToId != null;

      // Tertiary (2026-09-22): conv-level fallback when threadId is null. If the
      // receive side stamped the parent under a different threadId (":1", empty,
      // or a forum-topic id), threadKey-based lookups on the send side miss. The
      // parent record in inboundMsgs is keyed by (channel, conv, messageId) —
      // threadId-independent — so a lookupParent hit proves the addressed stamp
      // is reachable from this send path regardless of threadId format. Log the
      // hit as reply_parent_recovered so the audit trail shows why a subsequent
      // reply_quote allow at decide() is legitimate. No-op when isReply is false.
      let parentRecovered = false;
      if (isReply && (threadId == null || threadId === "")) {
        const parent_ms = lookupParent(channel, conv, replyToId);
        if (parent_ms) {
          parentRecovered = true;
          logLine({
            event: "reply_parent_recovered", via: "message_sending", channel, conv,
            threadId: threadId ?? null, replyToId,
            parentAddressed: !!parent_ms.addressed, parentSelf: !!parent_ms.self,
            parentHasStar: !!parent_ms.hasStar, parentOwnerBridge: !!parent_ms.ownerBridge,
          });
        }
      }

      let d = decide({
        channel, conv, threadId, content,
        isReply, replyTo: replyToId, quoteText,
        probe: shadow,
        senderId: turnSender?.senderId ?? null,
      });
      if (!d.allow && channel === "telegram" && bridgeStandaloneCard({ conv, threadId, content })) d = { ...d, allow: true, reason: "bridge_standalone_card" };
      // Honor the owner authorization before_tool_call already proved for this exact
      // payload (owner-send-preflight.js). Bound to rawContent (the body as the owner's
      // run emitted it, before id/hyperlink rewrites) + chat + reply anchor; single-use.
      // A non-owner send never minted the receipt, and any altered chat/content/anchor
      // or a stale/replayed receipt fails the binding, so loose-post protection stands.
      if (!d.allow && channel === "telegram") {
        let ownerPreflightReject;
        const ok = consumeOwnerSendPreflight(
          { channel, conv, content: rawContent, replyTo: replyToId, threadId, accountId: ctx?.accountId ?? null },
          reason => { ownerPreflightReject = reason; },
        );
        if (ok) {
          d = { ...d, allow: true, reason: ok.reason };
          logLine({ event: "owner_send_preflight_allow", via: "message_sending", channel, conv, threadId: threadId ?? null, replyToId: replyToId ?? null, by: ok.by });
        } else if (ownerPreflightReject && ownerPreflightReject !== "receipt_missing") {
          logLine({ event: "owner_send_preflight_reject", via: "message_sending", channel, conv, threadId: threadId ?? null, reason: ownerPreflightReject });
        }
      }
      logLine({
        event: d.allow ? "allow" : (shadow ? "announce_gate_detect" : "announce_gate_block"),
        via: "message_sending", reason: d.reason, channel, conv,
        breadcrumbAgeMs: crumbAge, ttlMs: cfg.announceBreadcrumbTtlMs,
        preview, shadow, dryRun: d.dryRun,
        isReply, replyToId: replyToId ?? null, parentRecovered,
        ...(!d.allow && manualProofFailure ? { manualProofFailure } : {}),
      });
      if (!d.allow && !d.dryRun && !shadow) return { cancel: true };
      reserveBody();
      return admittedContent();
    } catch (e) {
      try { logLine({ event: "error", via: "message_sending", error: String(e?.message || e) }); }
      catch { /* A log failure cannot bypass an authenticated script contract. */ }
      return requiresScriptPreflight ? { cancel: true } : undefined; // Strict script contracts fail closed; ordinary behavior is unchanged.
    }
  }

  // ============================================================
  // STALL WATCHDOG (log-only, 2026-09-10)
  // Per-turn liveness monitor. Arms on agent_turn_prepare; refreshes on
  // model_call_started/ended, before_message_write, before/after_tool_call,
  // message_sent; clears on agent_end. Sweep every 30s: warn at 90s of no
  // progress (turn_stall_warn), 'kill-requested' at 180s (turn_stall_kill_requested
  // + .stall-flag-<sessionKey> sentinel). NO kill, NO dedup-bypass, NO
  // suppression — 48h data collection to see whether vendored recovery
  // (stuckSessionAbortMs=180000 as of 2026-09-10) fires on real stalls.
  // ============================================================
  const STALL_WARN_MS = 90_000;
  const STALL_KILL_MS = 180_000;
  const STALL_SWEEP_MS = 30_000;
  const STALL_SENTINEL_STALE_MS = 10 * 60_000;
  const stallWatch = new Map(); // sessionKey -> {runId, startedAt, lastProgressAt, warnedAt, stalledAt}

  const sanitizeStallKey = (k) => String(k).replace(/[\/\\:]/g, "_");
  const stallArm = (sessionKey, runId) => {
    if (!sessionKey) return;
    const prev = stallWatch.get(sessionKey);
    // Same-run re-arm (e.g. retry) preserves accumulated liveness; different runId
    // supersedes (new turn wins) with warnedAt/stalledAt reset via fresh object.
    if (prev && runId != null && prev.runId === runId) { prev.lastProgressAt = Date.now(); return; }
    const now = Date.now();
    stallWatch.set(sessionKey, { runId: runId ?? null, startedAt: now, lastProgressAt: now, warnedAt: null, stalledAt: null });
  };
  const stallRefresh = (sessionKey, runId) => {
    if (!sessionKey) return;
    const st = stallWatch.get(sessionKey);
    if (!st) return;
    // Race guard: skip refresh from a stale event carrying a different runId.
    // Permissive when either side lacks runId (before_message_write / message_sent
    // don't reliably plumb runId per hook-types docs — sessionKey match is our signal).
    if (runId != null && st.runId != null && st.runId !== runId) return;
    st.lastProgressAt = Date.now();
  };
  const stallClear = (sessionKey, runId) => {
    if (!sessionKey) return;
    const st = stallWatch.get(sessionKey);
    if (!st) return;
    if (runId != null && st.runId != null && st.runId !== runId) return;
    stallWatch.delete(sessionKey);
  };
  // Sentinel cleanup (2026-09-13). A successful send or a clean agent_end on
  // a session is proof any earlier stall for that session has resolved. Unlink
  // any surviving .stall-flag-<sk> so zombie flags don't accumulate between
  // boot sweeps (the Sep-12 flag for -1002167535790:topic:15350 outlived its
  // own resolution and motivated this). Best-effort; ENOENT is expected and
  // stays silent.
  const stallSentinelUnlink = (sessionKey) => {
    if (!sessionKey) return;
    try {
      unlinkSync(join(EXTENSION_DIR, ".stall-flag-" + sanitizeStallKey(sessionKey)));
      logLine({ event: "stall_sentinel_cleared", sessionKey, via: "session_progress" });
    } catch (e) {
      if (e && e.code !== "ENOENT") {
        logLine({ event: "error", via: "stall_sentinel_clear", error: String(e?.message || e) });
      }
    }
  };
  const stallSweep = () => {
    const now = Date.now();
    try { sweepTurnAddressed(now); } catch (e) { logLine({ event: "error", via: "sweep_turn_addressed", error: String(e?.message || e) }); }
    for (const [sk, st] of stallWatch) {
      const ageMs = now - st.lastProgressAt;
      if (ageMs >= STALL_KILL_MS && st.stalledAt == null) {
        st.stalledAt = now;
        logLine({ event: "turn_stall_kill_requested", sessionKey: sk, runId: st.runId, ageMs });
        try {
          const flag = join(EXTENSION_DIR, ".stall-flag-" + sanitizeStallKey(sk));
          writeFileSync(flag, JSON.stringify({ sessionKey: sk, runId: st.runId, killRequestedAt: now, ageMs }));
        } catch (e) {
          logLine({ event: "error", via: "stall_sentinel_write", error: String(e?.message || e) });
        }
      } else if (ageMs >= STALL_WARN_MS && st.warnedAt == null) {
        st.warnedAt = now;
        logLine({ event: "turn_stall_warn", sessionKey: sk, runId: st.runId, ageMs });
      }
    }
  };
  // Boot sweep of stale sentinels: any .stall-flag-* older than 10min is housekeeping.
  try {
    const now = Date.now();
    for (const name of readdirSync(EXTENSION_DIR)) {
      if (!name.startsWith(".stall-flag-")) continue;
      const full = join(EXTENSION_DIR, name);
      try {
        const s = statSync(full);
        if (now - s.mtimeMs > STALL_SENTINEL_STALE_MS) {
          unlinkSync(full);
          logLine({ event: "stall_sentinel_swept", file: name, ageMs: now - s.mtimeMs });
        }
      } catch {}
    }
  } catch (e) {
    logLine({ event: "error", via: "stall_sweep_boot", error: String(e?.message || e) });
  }
  api.on("agent_turn_prepare", (event, ctx) => { try { stallArm(ctx?.sessionKey, ctx?.runId); } catch (e) { logLine({ event: "error", via: "stall_arm", error: String(e?.message || e) }); } return; });
  api.on("model_call_started", (event, ctx) => { try { stallRefresh(event?.sessionKey ?? ctx?.sessionKey, event?.runId ?? ctx?.runId); } catch (e) { logLine({ event: "error", via: "stall_refresh_model_start", error: String(e?.message || e) }); } return; });
  api.on("model_call_ended", (event, ctx) => { try { stallRefresh(event?.sessionKey ?? ctx?.sessionKey, event?.runId ?? ctx?.runId); } catch (e) { logLine({ event: "error", via: "stall_refresh_model_end", error: String(e?.message || e) }); } return; });
  api.on("before_message_write", (event, ctx) => { try { stallRefresh(event?.sessionKey ?? ctx?.sessionKey, ctx?.runId ?? null); } catch (e) { logLine({ event: "error", via: "stall_refresh_msg_write", error: String(e?.message || e) }); } return; });
  api.on("before_tool_call", (event, ctx) => { try { stallRefresh(ctx?.sessionKey, event?.runId ?? ctx?.runId); } catch (e) { logLine({ event: "error", via: "stall_refresh_tool_before", error: String(e?.message || e) }); } return; });
  api.on("after_tool_call", (event, ctx) => { try { stallRefresh(ctx?.sessionKey, event?.runId ?? ctx?.runId); } catch (e) { logLine({ event: "error", via: "stall_refresh_tool_after", error: String(e?.message || e) }); } return; });
  api.on("message_sent", (event, ctx) => { try { const sk = event?.sessionKey ?? ctx?.sessionKey; stallRefresh(sk, event?.runId ?? ctx?.runId); if (event?.success !== false) stallSentinelUnlink(sk); } catch (e) { logLine({ event: "error", via: "stall_refresh_msg_sent", error: String(e?.message || e) }); } return; });
  api.on("agent_end", (event, ctx) => { try { const sk = ctx?.sessionKey; stallClear(sk, event?.runId ?? ctx?.runId); stallSentinelUnlink(sk); } catch (e) { logLine({ event: "error", via: "stall_clear", error: String(e?.message || e) }); } return; });
  // Silence #77 (2026-09-10): clear the turn-addressed stamp when the turn ends.
  // Redundant with the prepare-side clear on the NEXT turn, but this closes the
  // stamp promptly and lets the sweep (15-min backstop) stay purely a safety net.
  api.on("agent_end", (event, ctx) => { try { clearTurnAddressed(ctx?.sessionKey, event?.runId ?? ctx?.runId); } catch (e) { logLine({ event: "error", via: "turn_addressed_clear", error: String(e?.message || e) }); } return; });
  const stallInterval = setInterval(stallSweep, STALL_SWEEP_MS);
  if (typeof stallInterval?.unref === "function") stallInterval.unref();
  logLine({ event: "stall_watchdog_armed", warnMs: STALL_WARN_MS, killMs: STALL_KILL_MS, sweepMs: STALL_SWEEP_MS });

  const cfg = readConfig();
  // Boot-time flag dump: log every shadow flag's RESOLVED value so state is
  // verifiable at a glance after any restart (a flag reading shadow:true here that
  // should be enforcing is a silent un-seal). Written to both console and guard-log.
  const flagState = {
    dryRun: cfg.dryRun,
    guestSyncShadowMode: cfg.guestSyncShadowMode,
    commandWindowShadowMode: cfg.commandWindowShadowMode,
    rapidFireShadowMode: cfg.rapidFireShadowMode,
    guestInitiateShadowMode: cfg.guestInitiateShadowMode,
    windowScopeShadowMode: cfg.windowScopeShadowMode,
    replyQuoteScopeShadowMode: cfg.replyQuoteScopeShadowMode,
    standingScopeShadowMode: cfg.standingScopeShadowMode,
    starParentScopeShadowMode: cfg.starParentScopeShadowMode,
    announceGateShadowMode: cfg.announceGateShadowMode,
  };
  logLine({ event: "boot_flag_state", ...flagState });
  const enforcing = Object.entries(flagState).filter(([k, v]) => k !== "dryRun" && v === false).map(([k]) => k);
  const shadowing = Object.entries(flagState).filter(([k, v]) => k !== "dryRun" && v === true).map(([k]) => k);
  console.log(`[outbound-spam-guard] registered ✓ dryRun=${cfg.dryRun} | ENFORCING: ${enforcing.join(", ") || "none"} | SHADOW: ${shadowing.join(", ") || "none"}`);
}

export default { register };
