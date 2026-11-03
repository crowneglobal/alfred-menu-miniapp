import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from './index.js';

// 11h (2026-10-28): the compaction crash shows the approved plain reason instead of being dropped.
test('a compaction crash reply is rewritten to the plain crash reason; other provider errors stay blocked', () => {
  const hooks = [];
  register({ on(name, fn) { if (name === 'message_sending') hooks.push(fn); } });
  const [sending] = hooks;
  const crash = sending({ to: 'telegram:-1003709395725', threadId: 1, content: '⚠️ Context is too large and auto-compaction could not recover this turn. Try again, use /compact, or use /new to start a fresh session.' }, { channelId: 'telegram' });
  assert.deepEqual(crash, { content: "⚠️ Crashed: this chat's history is too big to shrink." });
  const limit = sending({ to: 'telegram:-1003709395725', threadId: 1, content: "You've reached your Codex subscription usage limit." }, { channelId: 'telegram' });
  assert.notDeepEqual(limit, { content: "⚠️ Crashed: this chat's history is too big to shrink." });
});
