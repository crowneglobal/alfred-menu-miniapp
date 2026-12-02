import {
  isMessageTool,
  parseSessionKey,
  isSendToSource,
  extractLastAssistantText,
  shouldRelay,
  inScope,
  isBlankOrSentinel,
  countTurnSends,
  projectSlug,
  looksLikeNonReply,
} from "./core.js";
import { readFileSync, existsSync } from "fs";

let pass = 0, fail = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log(`  ok  ${name}`); }
  else { fail++; console.error(`FAIL  ${name}`); }
}
function eq(name, a, b) { ok(`${name} (got ${JSON.stringify(a)})`, JSON.stringify(a) === JSON.stringify(b)); }

console.log("== isMessageTool ==");
ok("mcp__openclaw__message", isMessageTool("mcp__openclaw__message"));
ok("bare message", isMessageTool("message"));
ok("not web_search", !isMessageTool("web_search"));
ok("not undefined", !isMessageTool(undefined));

console.log("== parseSessionKey ==");
eq("group+topic", parseSessionKey("agent:main:telegram:group:-1003547617051:topic:234"),
   { agentId: "main", provider: "telegram", kind: "group", chatId: "-1003547617051", threadId: "234" });
eq("dm no topic", parseSessionKey("agent:main:telegram:dm:6499856968"),
   { agentId: "main", provider: "telegram", kind: "dm", chatId: "6499856968", threadId: undefined });
eq("garbage", parseSessionKey("nonsense"), null);

console.log("== isSendToSource ==");
ok("no target => source", isSendToSource({ action: "send" }, "-100"));
ok("matching target", isSendToSource({ action: "send", target: "-100" }, "-100"));
ok("different target NOT source", !isSendToSource({ action: "send", target: "-999" }, "-100"));
ok("react is not a send", !isSendToSource({ action: "react" }, "-100"));

console.log("== extractLastAssistantText ==");
// Synthetic harness shape {role, content:[...]}
eq("blocks", extractLastAssistantText([
  { role: "user", content: "what time" },
  { role: "assistant", content: [ { type: "thinking", text: "hmm" }, { type: "text", text: "It's 3:46 PM CST." } ] },
]), "It's 3:46 PM CST.");
// Real CLI-row shape {message:{role,content}}
eq("nested message shape (real 234 line 684)", extractLastAssistantText([
  { type: "user", message: { role: "user", content: [ { type: "text", text: "what is time" } ] } },
  { type: "assistant", message: { role: "assistant", content: [ { type: "text", text: "It's 3:46 PM CST, Saturday June 13th." } ] } },
]), "It's 3:46 PM CST, Saturday June 13th.");
// tool_use only, no text => empty
eq("tool_use only", extractLastAssistantText([
  { role: "assistant", content: [ { type: "tool_use", name: "mcp__openclaw__message", input: { action: "send" } } ] },
]), "");
eq("string content", extractLastAssistantText([{ role: "assistant", content: "hello" }]), "hello");

console.log("== isBlankOrSentinel ==");
ok("empty", isBlankOrSentinel(""));
ok("whitespace", isBlankOrSentinel("   "));
ok("NO_REPLY", isBlankOrSentinel("NO_REPLY"));
ok("real answer not sentinel", !isBlankOrSentinel("It's 3:46 PM CST."));

console.log("== inScope ==");
ok("empty onlyTopics => all", inScope([], "-100", "5"));
ok("chatId match", inScope(["-100"], "-100", "5"));
ok("chatId:thread match", inScope(["-100:5"], "-100", "5"));
ok("wrong thread excluded", !inScope(["-100:7"], "-100", "5"));
ok("wrong chat excluded", !inScope(["-999"], "-100", "5"));

console.log("== shouldRelay (the decision) ==");
// CASE A bug: real inbound, zero send, has answer => RELAY
eq("Case A bug -> relay", shouldRelay({ trigger: "user", sourceSends: 0, otherChannelActions: 0, text: "It's 3:46 PM CST." }).relay, true);
// Normal turn: agent sent => skip (no double-post)
eq("sent -> skip", shouldRelay({ trigger: "user", sourceSends: 1, otherChannelActions: 0, text: "answer" }).relay, false);
// Deliberate react-only -> skip (no leak of meta)
eq("reacted -> skip", shouldRelay({ trigger: "user", sourceSends: 0, otherChannelActions: 1, text: "Acknowledged with a reaction" }).relay, false);
// Continuation/cron turn -> skip
eq("cron trigger -> skip", shouldRelay({ trigger: "cron", sourceSends: 0, otherChannelActions: 0, text: "No new reply has arrived" }).relay, false);
eq("heartbeat -> skip", shouldRelay({ trigger: "heartbeat", sourceSends: 0, otherChannelActions: 0, text: "x" }).relay, false);
// Empty / sentinel -> skip
eq("blank text -> skip", shouldRelay({ trigger: "user", sourceSends: 0, otherChannelActions: 0, text: "   " }).relay, false);
eq("NO_REPLY -> skip", shouldRelay({ trigger: "user", sourceSends: 0, otherChannelActions: 0, text: "NO_REPLY" }).relay, false);

console.log("== looksLikeNonReply (meta-text guard) ==");
// Verbalized-silence / meta / non-participation => caught (true)
ok("staying quiet", looksLikeNonReply("I'll stay quiet here, this is between the two of them."));
ok("human-to-human", looksLikeNonReply("This is a human-to-human conversation, I won't insert myself."));
ok("no reply needed", looksLikeNonReply("No reply is needed here."));
ok("not addressed to me", looksLikeNonReply("That message wasn't directed at me, so I'll let them handle it."));
ok("I won't chime in", looksLikeNonReply("I won't chime in on this one."));
ok("nothing to add", looksLikeNonReply("Nothing for me to add."));
ok("not my place", looksLikeNonReply("Not my place to respond."));
ok("I'll let them", looksLikeNonReply("I'll let them sort it out."));
ok("I shouldn't respond", looksLikeNonReply("I shouldn't respond to this; it's not for me."));
ok("no further message warranted (the 43x recap that double-posted 2026-06-16)", looksLikeNonReply("The cron job for the 43x daily follow-up was removed successfully, and the apology was already sent to the GBT zzz chat. Per Darren's explicit stop sending here, no further message is warranted — posting again would just add the noise he dislikes."));
ok("no further response necessary", looksLikeNonReply("Handled it. No further response necessary."));
// GENUINE replies => NOT caught (false) — precision guard must not over-suppress
ok("sent your message not meta", !looksLikeNonReply("I sent your message to the supplier just now."));
ok("time answer not meta", !looksLikeNonReply("It's 5:04 AM CST."));
ok("here answer not meta", !looksLikeNonReply("Yes, I'm here. What do you need?"));
ok("advice about user's email not meta", !looksLikeNonReply("You don't need to respond to that email — it's spam."));
ok("future action not meta", !looksLikeNonReply("I'll respond to Darren shortly with the quote."));
ok("normal sentence not meta", !looksLikeNonReply("The excavator hammer is $4,200 plus shipping."));
ok("empty not meta", !looksLikeNonReply(""));

console.log("== shouldRelay meta-text guard ==");
// meta/non-reply text in a non-mention group => SKIP (the new bulletproof guard)
eq("meta staying-quiet -> skip", shouldRelay({ trigger: "user", sourceSends: 0, otherChannelActions: 0, text: "I'll stay quiet, this is a human-to-human conversation." }).relay, false);
eq("meta no-reply-needed -> skip", shouldRelay({ trigger: "user", sourceSends: 0, otherChannelActions: 0, text: "No reply needed here, I'll let them handle it." }).relay, false);
// genuine intended answer in a non-mention group => still RELAYS (no over-suppression)
eq("genuine answer still relays", shouldRelay({ trigger: "user", sourceSends: 0, otherChannelActions: 0, text: "It's 5:04 AM CST." }).relay, true);
eq("advice answer still relays", shouldRelay({ trigger: "user", sourceSends: 0, otherChannelActions: 0, text: "You don't need to respond to that email — it's spam." }).relay, true);
// guard can be disabled explicitly
eq("guard off -> meta relays", shouldRelay({ trigger: "user", sourceSends: 0, otherChannelActions: 0, text: "I'll stay quiet.", guardMetaText: false }).relay, true);

console.log("== projectSlug ==");
eq("workspace slug", projectSlug("/Users/alfredo/AlfredCode/LLM-Tools"), "-Users-alfredo--openclaw-workspace");
eq("empty", projectSlug(""), "");

console.log("== countTurnSends (transcript scan) ==");
// Synthetic: prompt then a send to source => sourceSends 1
const synthSend = [
  { type: "user", message: { role: "user", content: "chat_id telegram:-100" } },
  { type: "assistant", message: { role: "assistant", content: [ { type: "tool_use", name: "mcp__openclaw__message", input: { action: "send", target: "-100" } } ] } },
];
eq("synthetic send-to-source", countTurnSends(synthSend, "-100").sourceSends, 1);
// telegram:-prefixed target normalizes
const synthPrefixed = [
  { type: "user", message: { role: "user", content: "x" } },
  { type: "assistant", message: { role: "assistant", content: [ { type: "tool_use", name: "mcp__openclaw__message", input: { action: "send", target: "telegram:-100" } } ] } },
];
eq("prefixed target normalizes", countTurnSends(synthPrefixed, "-100").sourceSends, 1);
// send to other chat => otherChannelActions, not source
const synthOther = [
  { type: "user", message: { role: "user", content: "x" } },
  { type: "assistant", message: { role: "assistant", content: [ { type: "tool_use", name: "mcp__openclaw__message", input: { action: "send", target: "-999" } } ] } },
];
eq("send to other chat", countTurnSends(synthOther, "-100"), { sourceSends: 0, otherChannelActions: 1, turnStartIdx: 0 });
// react => otherChannelActions
const synthReact = [
  { type: "user", message: { role: "user", content: "x" } },
  { type: "assistant", message: { role: "assistant", content: [ { type: "tool_use", name: "mcp__openclaw__message", input: { action: "react", target: "-100" } } ] } },
];
eq("react is channel action", countTurnSends(synthReact, "-100").otherChannelActions, 1);
// tool_result (user array) is NOT a turn boundary
const synthToolResult = [
  { type: "user", message: { role: "user", content: "real prompt -100" } },
  { type: "assistant", message: { role: "assistant", content: [ { type: "tool_use", name: "Bash", input: {} } ] } },
  { type: "user", message: { role: "user", content: [ { type: "tool_result", content: "ok" } ] } },
  { type: "assistant", message: { role: "assistant", content: [ { type: "tool_use", name: "mcp__openclaw__message", input: { action: "send", target: "-100" } } ] } },
];
eq("tool_result not boundary => send counted", countTurnSends(synthToolResult, "-100"), { sourceSends: 1, otherChannelActions: 0, turnStartIdx: 0 });

// Real-transcript regression for the test-3 false positive (only if file present).
const REAL = "/Users/alfredo/.claude/projects/-Users-alfredo--openclaw-workspace/a61c3885-aa0d-4c76-98b9-d16f941db4da.jsonl";
if (existsSync(REAL)) {
  const all = readFileSync(REAL, "utf-8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return { _bad: true }; } });
  const test3 = all.slice(0, 1701); // turn ending at the send-bearing turn
  eq("REAL test-3 turn detects send (was false-positive)", countTurnSends(test3, "-1003547617051").sourceSends >= 1, true);
  const beforeSend = all.slice(0, 1696); // same turn, before the send was written
  eq("REAL pre-send window => 0 source sends", countTurnSends(beforeSend, "-1003547617051").sourceSends, 0);
} else {
  console.log("  (skip real-transcript regression: file absent)");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
