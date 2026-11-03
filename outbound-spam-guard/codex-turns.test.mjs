import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rapidFireCheck, resetTurnSends } from './rules.js';
import { register } from './index.js';

const cfg = { rapidFireExemptCap: 5 };
const call = (sessionKey, runId, toolCallId, message = 'Here') => ({
  sessionKey, runId, toolCallId, replyTo: 'parent',
  params: { action: 'send', message, replyTo: 'parent' },
});

test('native policy and dynamic execution count once; actual second send stays blocked', () => {
  const first = call('codex-test-1', 'run-1', 'call-1');
  assert.equal(rapidFireCheck(first, cfg).count, 1);
  assert.equal(rapidFireCheck(first, cfg).count, 1);
  const next = call('codex-test-1', 'run-1', 'call-2');
  const denied = rapidFireCheck(next, cfg);
  assert.equal(denied.block, true);
  assert.equal(denied.count, 2);
  assert.deepEqual(rapidFireCheck(next, cfg), denied);
});

test('separate and interleaved runs cannot carry counters into each other', () => {
  assert.equal(rapidFireCheck(call('codex-test-2', 'a', '1'), cfg).count, 1);
  assert.equal(rapidFireCheck(call('codex-test-2', 'b', '1'), cfg).count, 1);
  assert.equal(rapidFireCheck(call('codex-test-2', 'a', '2'), cfg).block, true);
  assert.equal(rapidFireCheck(call('codex-test-2', 'b', '2'), cfg).block, true);
});

test('changed arguments cannot reuse an allowed tool call verdict', () => {
  assert.equal(rapidFireCheck(call('codex-test-3', 'a', '1'), cfg).count, 1);
  assert.equal(rapidFireCheck(call('codex-test-3', 'a', '1', 'Changed'), cfg).block, true);
});

test('argument key order does not turn a replay into a second send', () => {
  const first = call('codex-test-4', 'a', '1');
  rapidFireCheck(first, cfg);
  first.params = { replyTo: 'parent', message: 'Here', action: 'send' };
  assert.equal(rapidFireCheck(first, cfg).count, 1);
});

test('legacy hooks without IDs retain their turn reset and spam limits', () => {
  const first = { sessionKey: 'legacy-test', replyTo: 'parent' };
  resetTurnSends(first.sessionKey);
  assert.equal(rapidFireCheck(first, cfg).count, 1);
  assert.equal(rapidFireCheck(first, cfg).block, true);
  resetTurnSends(first.sessionKey);
  assert.equal(rapidFireCheck(first, cfg).count, 1);
});

test('different sessions with identical runtime IDs remain independent', () => {
  assert.equal(rapidFireCheck(call('codex-test-5', 'a', '1'), cfg).count, 1);
  assert.equal(rapidFireCheck(call('codex-test-6', 'a', '1'), cfg).count, 1);
});

test('registered hook accepts repeated checks and new runs, but rejects a new duplicate send', () => {
  const hooks = [];
  register({ on(name, fn) { if (name === 'before_tool_call') hooks.push(fn); } });
  const guard = hooks.find(fn => fn.toString().includes('rapidFireCheck'));
  assert.ok(guard);
  const event = { toolName: 'message', runId: 'hook-run-1', toolCallId: 'call-1',
    params: { action: 'send', message: 'Here', replyTo: 'parent' } };
  const ctx = { sessionKey: 'codex-hook-test' };
  assert.equal(guard(event, ctx), undefined);
  assert.equal(guard(event, ctx), undefined);
  assert.equal(guard({ ...event, toolCallId: 'call-2' }, ctx)?.block, true);
  assert.equal(guard({ ...event, runId: 'hook-run-2' }, ctx), undefined);
});
