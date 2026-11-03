// Execute the live register() hook in an isolated VM. Transport, logs and guard
// state are in-memory fakes; these tests cannot send messages or change live state.
// Run: node --test agent-end-session.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import * as core from "./core.js";

const source = readFileSync(new URL("./index.js", import.meta.url), "utf8");
function liveSection(start, end) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first);
  assert.ok(first >= 0 && last > first, "live function boundaries must exist");
  return source.slice(first, last).replace(/^export /, "");
}
const registerCode = liveSection("export function register(api) {", "export default { register };");
const gateCode = liveSection("export function rulesGate(", "\nconst HOME =");
const sourceMatchCode = liveSection("function sendMatchesSource(", "\n// Compact view");
const sessionKey = "agent:main:telegram:group:-1000000000001:topic:42";
const text = "The meeting is at 3pm tomorrow.";
const allow = { allow: true, dryRun: false, reason: "solicited" };
const block = { allow: false, dryRun: false, reason: "unsolicited_not_addressed" };

function runHook({ decisions = [allow, allow], config = {}, alreadySent = false } = {}) {
  const hooks = new Map();
  const calls = [], sends = [], errors = [], ledger = [], logs = [];
  const runs = new Map();
  if (alreadySent) runs.set("test-run", {
    sends: [{ success: true, sessionKey, to: "-1000000000001" }],
  });
  const sandbox = {
    ...core, runs, pluginRuntime: null, pluginConfigRef: null,
    spamDecide: (payload) => {
      calls.push(payload);
      return decisions[calls.length - 1] ?? block;
    },
    spamLog: () => {}, rulesLoadFailed: false,
    guardCfg: null, guardMatchers: null,
    readConfig: () => ({ enabled: true, dryRun: false, onlyTopics: [], ...config }),
    resolveTranscript: () => ({
      file: "synthetic.jsonl",
      entries: [{ type: "user", message: { content: "test request" } }],
    }),
    summarizeMessages: () => [],
    logLine: (entry) => logs.push(entry),
    appendLedger: (entry) => { ledger.push(entry); return "test-ledger"; },
    deliver: (...args) => sends.push(args),
    pruneRuns: () => {},
    console: { log: () => {}, error: (...args) => errors.push(args.join(" ")) },
  };
  const register = runInNewContext(`${gateCode}\n${sourceMatchCode}\n${registerCode}\nregister;`, sandbox);
  register({ on: (name, hook) => hooks.set(name, hook) });
  hooks.get("agent_end")({
    runId: "test-run", success: true,
    messages: [{ role: "assistant", content: text }],
  }, { sessionKey, messageProvider: "telegram", trigger: "user", workspaceDir: "/synthetic" });
  assert.deepEqual(errors, [], "agent_end must not swallow a ReferenceError");
  return { calls, sends, ledger, logs };
}

function assertPayloads(calls, expectedCount) {
  assert.equal(calls.length, expectedCount);
  for (const payload of calls) {
    assert.equal(payload.sessionKey, sessionKey);
    assert.equal(payload.channel, "telegram");
    assert.equal(payload.conv, "-1000000000001");
    assert.equal(payload.threadId, "42");
    assert.equal(payload.content, text);
    assert.equal(payload.enforceHoldNarration, true);
  }
}

test("default no-send turn passes its session key through both gates", () => {
  const result = runHook();
  assertPayloads(result.calls, 2);
  assert.equal(result.sends.length, 1);
  assert.equal(result.ledger.length, 1);
  assert.equal(result.sends[0][0], "-1000000000001");
  assert.equal(result.sends[0][1], "42");
  assert.equal(result.sends[0][2], text);
});

test("legacy relay path passes session key through the final gate", () => {
  const result = runHook({ config: { allowNarrationRelay: true } });
  assertPayloads(result.calls, 1);
  assert.equal(result.sends.length, 1);
  assert.equal(result.ledger.length, 0);
});

test("hold gate still blocks unauthorized replies before ledger or delivery", () => {
  const result = runHook({ decisions: [block] });
  assertPayloads(result.calls, 1);
  assert.equal(result.sends.length, 0);
  assert.equal(result.ledger.length, 0);
  assert.ok(result.logs.some((entry) => entry.event === "relay_blocked"));
});

test("final gate still blocks if authorization changes after the hold gate", () => {
  const result = runHook({ decisions: [allow, block] });
  assertPayloads(result.calls, 2);
  assert.equal(result.sends.length, 0);
  assert.equal(result.ledger.length, 1);
  assert.ok(result.logs.some((entry) => entry.event === "relay_blocked"));
});

test("a recorded successful source send still prevents a duplicate relay", () => {
  const result = runHook({ alreadySent: true });
  assert.equal(result.calls.length, 0);
  assert.equal(result.sends.length, 0);
  assert.equal(result.ledger.length, 0);
});
