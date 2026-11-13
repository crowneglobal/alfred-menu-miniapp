import test from 'node:test';
import assert from 'node:assert/strict';
import { registerDirectMenuGuard } from './direct-menu-guard.mjs';

const DARREN = '1078092674';
const FIO = '6623841750';

function harness() {
  const handlers = {};
  const logs = [];
  let clock = 1_000;
  registerDirectMenuGuard({ on: (name, handler) => { handlers[name] = handler; } }, {
    now: () => clock,
    ttlMs: 60_000,
    log: entry => logs.push(entry),
  });
  return { handlers, logs, tick: ms => { clock += ms; } };
}

const received = (handlers, { chatId = DARREN, senderId = chatId, messageId = '10', content = 'G', threadId = null } = {}) =>
  handlers.message_received(
    { senderId, messageId, content, threadId },
    { channelId: 'telegram', conversationId: `telegram:${chatId}` },
  );

test('blocks the AI reply to an owner direct-menu command', () => {
  const { handlers, logs } = harness();
  received(handlers, { messageId: '1086927', content: 'G' });
  assert.deepEqual(
    handlers.message_sending(
      { to: DARREN, content: 'Does G mean green?', metadata: { replyToId: '1086927' } },
      { channelId: 'telegram' },
    ),
    { cancel: true, cancelReason: 'direct_menu_command_reply' },
  );
  assert.equal(logs.at(-1).event, 'direct_menu_ai_reply_blocked');
});

test('blocks the unanchored AI follow-up to Alfreds own Guest Chats menu', () => {
  const { handlers } = harness();
  received(handlers, { messageId: '1086928', content: '**GUEST CHATS**' });
  assert.deepEqual(
    handlers.message_sending(
      { to: DARREN, content: 'What would you like to do with Guest Chats?' },
      { channelId: 'telegram' },
    ),
    { cancel: true, cancelReason: 'direct_menu_followup' },
  );
});

test('covers Fiorella aliases but leaves normal DMs, groups, and other users alone', () => {
  const { handlers } = harness();
  received(handlers, { chatId: FIO, messageId: '20', content: 'Guest' });
  assert.equal(
    handlers.message_sending(
      { to: FIO, content: 'normal', metadata: { replyToId: '20' } },
      { channelId: 'telegram' },
    ).cancel,
    true,
  );

  received(handlers, { chatId: FIO, messageId: '21', content: 'What is a guest?' });
  assert.equal(handlers.message_sending({ to: FIO, content: 'answer' }, { channelId: 'telegram' }), undefined);

  received(handlers, { chatId: '-100123', senderId: FIO, content: 'G', threadId: 7 });
  assert.equal(handlers.message_sending({ to: '-100123', content: 'answer' }, { channelId: 'telegram' }), undefined);

  received(handlers, { chatId: '123456', content: 'G' });
  assert.equal(handlers.message_sending({ to: '123456', content: 'answer' }, { channelId: 'telegram' }), undefined);
});

test('expires suppression markers', () => {
  const { handlers, tick } = harness();
  received(handlers, { messageId: '30', content: 'W' });
  tick(60_001);
  assert.equal(
    handlers.message_sending(
      { to: DARREN, content: 'late answer', metadata: { replyToId: '30' } },
      { channelId: 'telegram' },
    ),
    undefined,
  );
});

