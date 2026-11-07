// Chat -1003975667535 msg 142: a read-only turn claimed "The list now has 15 numbered examples".
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerCompletionCheck } from './completion-check.mjs';

const ctx = { agentId: 'main', trigger: 'user', channel: 'telegram', runId: 'r1', senderId: '1078092674',
  sessionKey: 'agent:main:telegram:group:-1003975667535:topic:1', toolAuthority: { assertActive() {} } };
function harness() {
  const hooks = {}, logs = [];
  registerCompletionCheck({ on: (name, fn) => { hooks[name] = fn; } }, { log: entry => logs.push(entry) });
  hooks.before_prompt_build({}, ctx);
  const tool = (code) => hooks.after_tool_call({ toolName: 'exec', params: { code }, result: { ok: true } }, ctx);
  const finalize = text => hooks.before_agent_finalize({ lastAssistantMessage: text }, ctx);
  return { tool, finalize, logs };
}
const READ = "return await message({action:'read',messageId:'141'});";
const CLAIM = 'The list now has 15 numbered examples grouped by category.';

test('a read-only turn that claims a change is revised with the claimed-change review', () => {
  const h = harness();
  h.tool(READ);
  const out = h.finalize(CLAIM);
  assert.equal(out?.action, 'revise');
  assert.match(out.retry.instruction, /no call in this turn changed anything/);
  assert.equal(h.logs.at(-1).event, 'claimed_change_review');
});

test('the same claim after a real edit gets only the normal completion review', () => {
  const h = harness();
  h.tool(READ);
  h.tool("await message({action:'edit',messageId:'141',message:'1. a'});");
  const out = h.finalize(CLAIM);
  assert.equal(out?.retry?.idempotencyKey, 'alfred-completion-review-v1');
});

test('a plain answer with no claim after a read is not flagged as a false change', () => {
  const h = harness();
  h.tool(READ);
  const out = h.finalize('The digest lists 15 of the 41 blocked messages.');
  assert.notEqual(out?.retry?.idempotencyKey, 'alfred-claimed-change-v1');
});

// 2026-11-05 (DRO, "Action Bias"): replies that end on a gap are revised once unless a worker was started.
import { handsBack, HANDBACK_REVIEW } from './completion-check.mjs';
const SPAWN = "return await sessions_spawn({task:'measure the Telegram edit delay', model:'anthropic/claude-fable-5'});";
test('a worked turn that ends on "remains unverified" is revised with the hand-back review', () => {
  const h = harness();
  h.tool(READ);
  const r = h.finalize('Reported activation and 0.49-second test. Fresh Telegram end-to-end timing remains unverified.');
  assert.equal(r?.retry?.idempotencyKey, 'alfred-handback-v1');
  assert.equal(h.logs.find(l => l.event === 'handback_review')?.match, 'remains unverified');
});
test('asking the owner to open Chrome is a hand-back; "Darren, tap the button" is not', () => {
  assert.equal(handsBack('No transcription request was submitted and no settings changed.\n\n❗️Open Chrome with your existing Telegram Web session so I can inspect it.'), true);
  assert.equal(handsBack('Live. Tested with a 29s voice note: 0.49s. Darren, tap the button and tell me what you see.'), false);
  assert.equal(handsBack('Working on it: measuring the Telegram edit delay, ~3 min.'), false);
});
test('the same gap after a worker was started this turn passes through', () => {
  const h = harness();
  h.tool(SPAWN);
  const r = h.finalize('Next: Telegram end-to-end timing, worker started, ~3 min. Visible-edit delay remains unmeasured until it reports.');
  assert.notEqual(r?.retry?.idempotencyKey, 'alfred-handback-v1');
  assert.equal(h.logs.some(l => l.event === 'handback_review'), false);
});
test('the hand-back recovery starts coding work on Sol and replaces a silent worker after 90 seconds', () => {
  assert.match(HANDBACK_REVIEW, /openai\/gpt-6\.1-sol for coding/);
  assert.match(HANDBACK_REVIEW, /no tool call, file change or other observable progress after 90 seconds is stalled/);
  assert.doesNotMatch(HANDBACK_REVIEW, /claude-fable-5 unless the request names one/);
});
test('a hand-back in an explicit group send is held once, then not again', () => {
  const hooks = {}, logs = [];
  registerCompletionCheck({ on: (name, fn) => { hooks[name] = fn; } }, { log: entry => logs.push(entry) });
  hooks.before_prompt_build({}, ctx);
  hooks.after_tool_call({ toolName: 'exec', params: { code: READ }, result: { ok: true } }, ctx);
  const send = () => hooks.before_tool_call({ toolName: 'message', params: { action: 'send', target: '-1003975667535:topic:1', message: 'Nothing was changed. The next step would be a native test.' } }, ctx);
  assert.equal(send()?.blockReason, HANDBACK_REVIEW);
  assert.notEqual(send()?.blockReason, HANDBACK_REVIEW);
});

test('talking about mock-ups without attaching or linking them is a hand-back', () => {
  assert.equal(handsBack('I checked the revised mockups: they incorrectly turn metrics into cards.'), true);
  assert.equal(handsBack('Three layouts, pick one:\n1. MEDIA:/tmp/openclaw/banking-676-mockups/collapsed.png\n2. https://bank.local/preview/2\nDarren, pick 1 or 2.'), false);
});
