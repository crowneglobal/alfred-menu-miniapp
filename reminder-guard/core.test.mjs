import test from 'node:test';
import assert from 'node:assert/strict';
import { decide } from './core.js';
const job = { id: 'a99f', name: 'Tesla DTC Follow-up PM', delivery: { to: 'telegram:-1002372797506:topic:1' } };
const lookup = id => (id === 'a99f' ? job : null);
const call = (action, sessionKey) => decide({ toolName: 'cron', params: { action, jobId: 'a99f' } }, { sessionKey }, lookup);

test('the Tesla chat can delete its own reminder', () => {
  assert.equal(call('remove', 'agent:main:telegram:group:-1002372797506:topic:1').allow, true);
});
test('the main session cannot delete a reminder that posts to the Tesla chat (10-27 bypass)', () => {
  const d = call('remove', 'agent:main:main');
  assert.equal(d.allow, false);
  assert.match(d.reason, /only be changed or deleted from that chat/);
});
test('another group cannot change it either; reading and creating stay open', () => {
  assert.equal(call('update', 'agent:main:telegram:group:-1004342097833:topic:418').allow, false);
  assert.equal(call('list', 'agent:main:main').allow, true);
  assert.equal(decide({ toolName: 'cron', params: { action: 'add' } }, { sessionKey: 'agent:main:main' }, lookup).allow, true);
});
