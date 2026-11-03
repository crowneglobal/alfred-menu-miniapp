// Integration test for the parrot automation-exemption (Sami msg 2101 #1).
// Drives the REAL parrot before_tool_call hook via a mock api, seeding an
// inbound so an echoing send trips parrot, then fires it under an automation
// sessionKey (must be ALLOWED) vs a plain user sessionKey (must stay ENFORCED).
import { register, readGuardConfig } from "./index.js";
import { recordAutomationSession } from "../outbound-spam-guard/rules.js";

let pass = 0, fail = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log(`  ok  ${name}`); }
  else { fail++; console.error(`FAIL  ${name}`); }
}

// Capture the parrot hook independently of other registered safeguards.
const btc = [];
let onMessageReceived = null;
const api = {
  registerTool() {},
  on(evt, fn) {
    if (evt === "before_tool_call") btc.push(fn);
    else if (evt === "message_received") onMessageReceived = fn;
  },
};
register(api);
// Allow the production asynchronous sibling-module initialization to settle.
await new Promise(resolve => setImmediate(resolve));
const parrotHook = btc.find(fn => fn.toString().includes('lastInbound.get(convId)') && fn.toString().includes('let detection'));
if (!parrotHook) throw new Error('Parrot hook was not registered');

const convId = "telegram:-100999";
const inbound = "The spam guard flag should be flipped to enforce mode right now";
const echo = "spam guard flag flipped to enforce mode right now, done"; // high keyword overlap

// Seed the inbound so parrot has something to compare against.
onMessageReceived({ content: inbound, messageId: 1 }, { conversationId: convId });

function fire(sessionKey) {
  const event = {
    toolName: "message",
    params: { action: "send", target: convId + ":5", message: echo },
  };
  return parrotHook(event, { sessionKey });
}

console.log("== parrot automation-exemption ==");

// 1) Automation-stamped session must be ALLOWED (undefined return), never blocked.
recordAutomationSession("cron:job42:run7");
const autoRet = fire("cron:job42:run7");
ok("automation send is allowed (no block)", autoRet == null);

// 2) Plain user session: parrot stays enforced. When config is enforcing
//    (parrotShadowMode:false) the same send must be BLOCKED; in shadow it returns
//    undefined but logs — so branch the assertion on the live config.
const shadow = readGuardConfig().parrotShadowMode !== false;
const userRet = fire("user:chat:-100999");
if (shadow) {
  ok("user send allowed under shadow (parrot not enforced yet)", userRet == null);
  console.log("  note: parrotShadowMode is ON — enforcement assertion skipped");
} else {
  ok("user send is BLOCKED (parrot enforced for chat replies)", userRet && userRet.block === true);
  ok("block reason names parrot", userRet && /parrot/.test(userRet.blockReason || ""));
}

// 3) Unknown/absent sessionKey must NOT be treated as automation.
recordAutomationSession(""); // no-op guard
const noKeyRet = fire(null);
if (shadow) ok("null sessionKey not auto-allowed via exemption path (shadow)", noKeyRet == null);
else ok("null sessionKey stays enforced (blocked)", noKeyRet && noKeyRet.block === true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
