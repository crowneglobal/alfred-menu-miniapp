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
