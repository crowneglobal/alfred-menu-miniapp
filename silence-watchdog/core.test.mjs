import test from 'node:test';
import assert from 'node:assert/strict';
import { createWatchdog } from './core.js';

const dispatch = (text, extra = {}) => [{ ctx: { SenderId: '1078092674', MessageSid: '426', Body: text, WasMentioned: false, ...extra } },
  { sessionKey: 'agent:main:telegram:group:-1004342097833:topic:418' }];
function rig(ticket = null, { bugTicket = null, bridge = true } = {}) {
  const timers = [], sent = [], bugs = [], updates = [];
  let clock = 0, nextId = 900;
  // The watchdog bug is keyed to the unanswered comment (426) since 400A; its ledger state is `bugTicket`.
  const dog = createWatchdog({ send: async (p, text) => { sent.push({ text }); return { messageId: String(nextId++) }; },
    updateTicket: async req => { updates.push(req); },
    openBug: bridge ? async req => { bugs.push(req); } : null, now: () => clock, setTimer: (fn) => timers.push(fn),
    ticketFor: p => bugTicket && p.messageId === '426' ? bugTicket : ticket });
  const settle = () => new Promise(r => setImmediate(r));
  return { dog, timers, sent, bugs, updates, settle, tick: ms => { clock += ms; }, setBug: t => { bugTicket = t; }, fire: () => timers.shift()() };
}

test('an unanswered owner message gets a bug ticket keyed to itself after 2 minutes, with the report, no alert post (400A)', async () => {
  const r = rig(); r.dog.onDispatch(...dispatch('Alfred get me this format back'));
  r.fire(); await r.settle();
  assert.equal(r.sent.length, 0);
  assert.equal(r.bugs.length, 1);
  assert.equal(r.bugs[0].messageId, '426');
  assert.match(r.bugs[0].report, /^⚠️ No reply to this after 2 minutes, and Alfred is not working on it\./);
  assert.doesNotMatch(r.bugs[0].report, /Opening a #Bug ticket/);
  assert.match(r.bugs[0].text, /^cc Watchdog #Bug \(diagnose only/);
});

test('without the bridge, or when it refuses the ticket, the report is posted as a plain reply instead', async () => {
  const alone = rig(null, { bridge: false }); alone.dog.onDispatch(...dispatch('Alfred get me this format back'));
  alone.fire(); await alone.settle();
  assert.equal(alone.sent.length, 1);
  assert.match(alone.sent[0].text, /^⚠️ No reply to this after 2 minutes/);
  const refused = rig(); refused.dog.onDispatch(...dispatch('Alfred x'));
  const dog = createWatchdog({ send: async (p, text) => { refused.sent.push({ text }); return { messageId: '1' }; }, openBug: async () => { throw new Error('bridge down'); },
    now: () => 0, setTimer: fn => refused.timers.push(fn), ticketFor: () => null });
  dog.onDispatch(...dispatch('Alfred y', { MessageSid: '430' })); refused.timers.pop()(); await refused.settle();
  assert.match(refused.sent.at(-1).text, /^⚠️ No reply to this after 2 minutes/);
});

test('an Alfred post in the same topic cancels the alert', () => {
  const r = rig(); r.dog.onDispatch(...dispatch('Alfred cc do it'));
  r.dog.onSent({ to: 'telegram:-1004342097833', success: true, content: 'Done.' }, { sessionKey: 'agent:main:telegram:group:-1004342097833:topic:418' });
  r.fire();
  assert.equal(r.sent.length, 0);
});

test('while Alfred is still working it says so, then gives the reason at 10 minutes', async () => {
  const sk = { sessionKey: 'agent:main:telegram:group:-1004342097833:topic:418' };
  const r = rig(); r.dog.onAgentStart(sk);
  r.dog.onDispatch(...dispatch('x', { WasMentioned: true }));
  r.tick(120_000); r.fire();
  r.dog.onTool({ toolName: 'exec' }, sk);
  r.tick(480_000); r.fire(); await r.settle();
  assert.equal(r.sent.length, 1); assert.match(r.sent[0].text, /Still working/);
  assert.equal(r.bugs.length, 1);
  assert.match(r.bugs[0].report, /^⚠️ Still no reply after 10 minutes\. Alfred has been working for 10 min with 1 tool step, last was exec 8 min ago/);
  assert.doesNotMatch(r.bugs[0].report, /Opening a #Bug ticket/);
});

test('a confirmed send is an answer; a failed or other-topic send is not', () => {
  const r = rig(); r.dog.onDispatch(...dispatch('Alfred hi'));
  r.dog.onSent({ to: '-1004342097833', success: false, content: 'blocked' }, {});
  r.dog.onSent({ to: '-1004342097833', success: true, content: 'hi' }, { sessionKey: 'agent:main:telegram:group:-1004342097833:topic:7' });
  assert.equal(r.dog.pending.size, 1);
});

test('a silence opens one diagnose-only #Bug ticket on the unanswered comment, and the chat stays quiet while it is open', async () => {
  const r = rig(); r.dog.onDispatch(...dispatch('Alfred one'));
  r.fire(); await r.settle();
  assert.equal(r.bugs.length, 1);
  assert.equal(r.bugs[0].messageId, '426');
  assert.match(r.bugs[0].text, /^cc Watchdog #Bug \(diagnose only/);
  assert.match(r.bugs[0].text, /https:\/\/t\.me\/c\/4342097833\/418\/426/);
  r.setBug({ reference: '95A', state: 'running' });
  r.dog.onDispatch(...dispatch('Alfred two', { MessageSid: '427' }));
  r.fire(); await r.settle();
  assert.equal(r.sent.length, 0); assert.equal(r.bugs.length, 1);
  r.setBug({ reference: '95A', state: 'completed' });
  r.dog.onDispatch(...dispatch('Alfred three', { MessageSid: '428' }));
  r.fire(); await r.settle();
  assert.equal(r.sent.length, 0); assert.equal(r.bugs.length, 2);
  assert.equal(r.bugs[1].messageId, '428');
});

test('non-owner and unaddressed messages are ignored', () => {
  const r = rig();
  r.dog.onDispatch({ ctx: { SenderId: '42', MessageSid: '1', Body: 'Alfred hi' } }, { sessionKey: 'agent:main:telegram:group:-1001' });
  r.dog.onDispatch(...dispatch('just chatting with the team'));
  assert.equal(r.timers.length, 0);
});

test('a ticket notice does not count as an answer, and a crashed ticket alerts', async () => {
  const ticket = { reference: '86A', state: 'running' };
  const r = rig(ticket); r.dog.onDispatch(...dispatch('Alfred cc why'));
  r.dog.onSent({ to: '-1004342097833', success: true, content: 'Ticket #86A Starting now 🎫 Merge #Bug' }, {});
  r.fire(); assert.equal(r.sent.length, 0);
  ticket.state = 'error'; r.fire(); await r.settle();
  assert.match(r.updates[0].text, /stopped: /);
  assert.equal(r.sent.length, 0);
  assert.equal(r.bugs.length, 0);
});

test('a parked ticket alerts and a completed ticket stays quiet', async () => {
  const parked = rig({ reference: '88A', state: 'deferred' }); parked.dog.onDispatch(...dispatch('Alfred cc x')); parked.fire(); await parked.settle();
  assert.match(parked.updates[0].text, /parked, never started/);
  const refused = rig({ reference: '90A', state: 'aborted', notStarted: true }); refused.dog.onDispatch(...dispatch('Alfred cc z')); refused.fire();
  assert.equal(refused.sent.length, 0);
  const done = rig({ reference: '89A', state: 'completed', completedAt: new Date(0).toISOString() }); done.dog.onDispatch(...dispatch('Alfred cc y'));
  done.dog.onSent({ to: '-1004342097833', success: true, content: '✅ Done #89A: x' }, { sessionKey: 'agent:main:telegram:group:-1004342097833:topic:418' }); done.fire();
  assert.equal(done.sent.length, 0);
});

test('the shorter ticket notice (no number in the status line) is still not an answer', () => {
  const r = rig({ reference: '92A', state: 'running' }); r.dog.onDispatch(...dispatch('Alfred cc check'));
  r.dog.onSent({ to: '-1004342097833', success: true, content: 'Starting now\n🎫 Reminder change verification\n#Bug | #92A' }, {});
  assert.equal(r.dog.pending.size, 1);
});

test('a ticket whose answer failed to post says so in plain words (92A)', async () => {
  const { ticketReason } = await import('./core.js');
  assert.match(ticketReason({ state: 'error', error: 'Stream closed', resultText: 'Both Tesla reminders were deleted.' }), /answer could not be posted/);
  assert.match(ticketReason({ state: 'error', error: 'Claude Code did not confirm a successful result' }), /usage limit/);
});

test('a confirmed final edit is visible without a duplicate completion reply', async () => {
 const r = rig({reference:'85A',state:'completed',replyIds:['613']});
 r.dog.onDispatch(...dispatch('Alfred make this live'));r.tick(130000);r.fire();await r.settle();
 assert.equal(r.sent.length,0);assert.equal(r.bugs.length,0);assert.equal(r.updates.length,0);
});
