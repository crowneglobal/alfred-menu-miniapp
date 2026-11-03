import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createTelegramSourceHistory, publicCustomEmoji } from './index.mjs';
import { WORKER_SOURCE } from './worker-source.mjs';

// Injected mocks only: no source process, network, DB or sends.
const CHAT = '-1004342097833', BOT = 1675873115, OWNER = '1078092674';
// SYNTHETIC fixture IDs only, NOT recovered owner-selected artwork. Never use these in production.
const BLUE = '5368324170671202286', RED = '5420323339723881652'; // > 2^53, must stay strings
const scope = { accountId: 'default', botUserId: BOT, chatId: CHAT, threadId: 418, senderId: OWNER, sessionKey: 'k', assertCurrent() {} };
const message = (id, over = {}) => ({ messageId: id, chatId: CHAT, sourceChatId: CHAT, phase: 'current', botUserId: BOT, topicVerified: true,
  threadId: 418, senderId: OWNER, senderName: 'D', timestamp: 't', body: '🔵 this for opus Alfred', replyToId: null, attachment: null,
  customEmoji: [{ type: 'custom_emoji', offset: 0, length: 2, custom_emoji_id: BLUE }], ...over });
const reader = (messages, authorizeMessage = async () => true) => createTelegramSourceHistory({
  authorizeCurrent: async () => scope, authorizeMessage, reauthorizeCurrent: async () => true,
  publishAttachment: async () => ({}), cursorKey: 'test-key',
  run: async () => ({ ownerId: Number(OWNER), botUserId: BOT, chatId: CHAT, sourceChatId: CHAT, phase: 'current',
    predecessorChatId: null, messages, hasMore: false, examinedCount: messages.length }) });

test('publishes exact custom emoji identity with original UTF-16 span', async () => {
  const red = message(1056, { body: '🔴and use this for a stalled errored task stream Alfred',
    customEmoji: [{ type: 'custom_emoji', offset: 0, length: 2, custom_emoji_id: RED }] });
  const r = await reader([message(1055), red])({ action: 'read' });
  assert.deepEqual(r.messages.map(m => m.entities), [
    [{ type: 'custom_emoji', offset: 0, length: 2, custom_emoji_id: BLUE }],
    [{ type: 'custom_emoji', offset: 0, length: 2, custom_emoji_id: RED }]]);
  assert.equal(r.messages[0].body.slice(0, 2), '🔵');
  assert.equal(r.messages[0].provenance.visualIdentityVerified, false);
});

test('supplementary characters before the emoji keep UTF-16 offsets', () => {
  const body = '𝔸👍🏽 🔵 ok'; // 𝔸=2, 👍🏽=4, space=1 → 🔵 at 7
  const out = publicCustomEmoji({ body, customEmoji: [{ type: 'custom_emoji', offset: 7, length: 2, custom_emoji_id: BLUE }] });
  assert.deepEqual(out, [{ type: 'custom_emoji', offset: 7, length: 2, custom_emoji_id: BLUE }]);
  assert.equal(body.slice(7, 9), '🔵');
});

test('rejects invalid entities without guessing IDs', () => {
  const body = 'a🔵b';
  const bad = [
    { type: 'custom_emoji', offset: 2, length: 1, custom_emoji_id: BLUE },          // starts inside surrogate pair
    { type: 'custom_emoji', offset: 1, length: 1, custom_emoji_id: BLUE },          // ends inside surrogate pair
    { type: 'custom_emoji', offset: 3, length: 2, custom_emoji_id: BLUE },          // past end
    { type: 'custom_emoji', offset: -1, length: 2, custom_emoji_id: BLUE },
    { type: 'custom_emoji', offset: 1, length: 0, custom_emoji_id: BLUE },
    { type: 'custom_emoji', offset: 1.5, length: 2, custom_emoji_id: BLUE },
    { type: 'custom_emoji', offset: 1, length: 2, custom_emoji_id: 5368324170671202286 }, // number lost precision
    { type: 'custom_emoji', offset: 1, length: 2, custom_emoji_id: '0' },
    { type: 'custom_emoji', offset: 1, length: 2, custom_emoji_id: '0123' },
    { type: 'custom_emoji', offset: 1, length: 2, custom_emoji_id: '9223372036854775808' }, // 2^63
    { type: 'custom_emoji', offset: 1, length: 2, custom_emoji_id: '1e5' },
    { type: 'bot_command', offset: 1, length: 2, custom_emoji_id: BLUE },
    { type: 'custom_emoji', offset: 1, length: 2, custom_emoji_id: BLUE, url: 'https://x' }, // extra key
    null, [], 'custom_emoji'];
  assert.deepEqual(publicCustomEmoji({ body, customEmoji: bad }), []);
  assert.deepEqual(publicCustomEmoji({ body, customEmoji: [{ type: 'custom_emoji', offset: 1, length: 2, custom_emoji_id: '9223372036854775807' }] }),
    [{ type: 'custom_emoji', offset: 1, length: 2, custom_emoji_id: '9223372036854775807' }]);
  assert.deepEqual(publicCustomEmoji({ body: '', customEmoji: [{ type: 'custom_emoji', offset: 0, length: 1, custom_emoji_id: BLUE }] }), []);
  assert.deepEqual(publicCustomEmoji({ body, customEmoji: 'x' }), []);
  assert.deepEqual(publicCustomEmoji({ body }), []);
  assert.deepEqual(publicCustomEmoji({ body, customEmoji: Array(101).fill({ type: 'custom_emoji', offset: 1, length: 2, custom_emoji_id: BLUE }) }), []);
});

test('denied messages never publish emoji metadata', async () => {
  const seen = [];
  const r = await reader([message(1055, { senderId: '999' }), message(1077)], async (_s, m) => { seen.push(m.messageId); return m.senderId === OWNER; })({ action: 'read' });
  assert.deepEqual(seen, [1055, 1077]);
  assert.deepEqual(r.messages.map(m => m.messageId), [1077]);
  assert.ok(!JSON.stringify(r).includes('"senderId":"999"'));
});

test('scope gates still reject before emoji handling', async () => {
  await assert.rejects(reader([message(1055, { topicVerified: false })])({ action: 'read' }), /SOURCE_MESSAGE_MISMATCH/);
  await assert.rejects(reader([message(1055, { threadId: 1 })])({ action: 'read' }), /SOURCE_MESSAGE_MISMATCH/);
});

// Extracted worker helper only; runs with plain python3 on fake entity objects.
const helper = WORKER_SOURCE.slice(WORKER_SOURCE.indexOf('def custom_emoji_of('), WORKER_SOURCE.indexOf('\nasync def retrieve('));
const py = cases => JSON.parse(execFileSync('python3', ['-c', `${helper}
import json
class MessageEntityCustomEmoji:
    def __init__(s,o,n,d):s.offset,s.length,s.document_id=o,n,d
class MessageEntityBotCommand:
    def __init__(s,o,n):s.offset,s.length=o,n
class M:
    def __init__(s,text,entities,rich=False):s.message=text;s.entities=entities;s.rich_message=rich
${cases}`], { encoding: 'utf8', env: { PATH: process.env.PATH } }));

test('worker serializes custom emoji document_id as exact string', () => {
  assert.ok(helper.startsWith('def custom_emoji_of(') && helper.includes('return out'));
  assert.deepEqual(py(`t='𝔸🔵 x'
m=M(t,[MessageEntityCustomEmoji(2,2,${BLUE}),MessageEntityBotCommand(0,1),MessageEntityCustomEmoji(0,2,9223372036854775807)])
print(json.dumps(custom_emoji_of(m,t)))`), [
    { type: 'custom_emoji', offset: 2, length: 2, custom_emoji_id: BLUE },
    { type: 'custom_emoji', offset: 0, length: 2, custom_emoji_id: '9223372036854775807' }]);
});

test('worker drops invalid spans, IDs and synthesized rich text', () => {
  assert.deepEqual(py(`t='a🔵b'
bad=[MessageEntityCustomEmoji(2,1,1),MessageEntityCustomEmoji(1,1,1),MessageEntityCustomEmoji(3,2,1),
  MessageEntityCustomEmoji(-1,2,1),MessageEntityCustomEmoji(1,0,1),MessageEntityCustomEmoji(1,2,0),
  MessageEntityCustomEmoji(1,2,2**63),MessageEntityCustomEmoji(1,2,True),MessageEntityCustomEmoji(1,2,'${BLUE}'),
  MessageEntityCustomEmoji(1.0,2,1)]
print(json.dumps([custom_emoji_of(M(t,bad),t),
  custom_emoji_of(M('',[MessageEntityCustomEmoji(0,2,1)],True),'🔵 rich'),
  custom_emoji_of(M(t,[MessageEntityCustomEmoji(1,2,1)]),t+' '),
  custom_emoji_of(M(t,None),t)]))`), [[], [], [], []]);
});
