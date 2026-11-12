import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLink, makeLinkReadFactory, recentEnough } from './link-read-tool.mjs';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ctx = (sender = '1078092674') => ({ agentId: 'main', requesterSenderId: sender, assertInvocationCurrent() {},
  sessionKey: 'agent:main:telegram:group:-1003975667535', messageChannel: 'telegram', agentAccountId: 'default',
  deliveryContext: { channel: 'telegram', to: 'telegram:-1003975667535', accountId: 'default' },
  config: { channels: { telegram: { botToken: '1675873115:fake' } } } });
const member = async url => ({ json: async () => (url.includes('-1001754361256') ? { ok: true, result: { type: 'supergroup' } } : { ok: false }) });
// Owner link reads need a security code (S1); these tests start already verified.
const verified = { require: async ({ owners }) => owners[0] };
const msg = { messageId: 5964, chatId: '-1001754361256', threadId: null, senderName: 'Alfred', senderId: '1675873115', timestamp: 't', body: 'hello' };

test('parses plain and topic links', () => {
  assert.deepEqual(parseLink('https://t.me/c/1754361256/5964'), { chatId: '-1001754361256', threadId: null, messageId: 5964 });
  assert.deepEqual(parseLink('t.me/c/3547617051/220/3405'), { chatId: '-1003547617051', threadId: 220, messageId: 3405 });
  assert.equal(parseLink('https://example.com/c/1/2'), null);
});

test('an owner link to another Alfred group returns that message', async () => {
  const calls = [];
  const tool = makeLinkReadFactory({ fetchImpl: member, codes: verified, run: async p => { calls.push(p); return { messages: p.scope.threadId === null ? [msg] : [] }; } }).create(ctx());
  const out = await tool.execute('1', { url: 'https://t.me/c/1754361256/5964' });
  assert.equal(out.details.body, 'hello');
  assert.equal(calls[0].scope.chatId, '-1001754361256');
});

test('non-Alfred groups are refused', async () => {
  const tool = makeLinkReadFactory({ fetchImpl: member, codes: verified, run: async () => ({ messages: [msg] }) }).create(ctx());
  await assert.rejects(tool.execute('1', { url: 'https://t.me/c/9999999999/1' }), /LINK_NOT_AN_ALFRED_GROUP/);
});

// 1D3: registered (non-owner) users read with their own account; the worker refuses unregistered ones.
test('a registered user reads a link with their own account and the use is logged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reg-log-'));
  process.env.SAFETY_REGISTERED_SEARCH_LOG = join(dir, 'log.jsonl');
  try {
    const calls = [];
    const tool = makeLinkReadFactory({ fetchImpl: member, codes: verified, run: async p => { calls.push(p); return { messages: p.scope.threadId === null ? [{...msg,senderId:p.scope.senderId}] : [] }; } }).create(ctx('42'));
    const out = await tool.execute('1', { url: 'https://t.me/c/1754361256/5964' });
    assert.equal(out.details.body, 'hello');
    assert.equal(calls[0].scope.senderId, '42');
    const lines = readFileSync(process.env.SAFETY_REGISTERED_SEARCH_LOG, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].senderId, '42');
    assert.equal(lines[0].tool, 'telegram_link_read');
  } finally { delete process.env.SAFETY_REGISTERED_SEARCH_LOG; rmSync(dir, { recursive: true, force: true }); }
});

test('an unregistered user gets the worker refusal, and owners are not logged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reg-log-'));
  process.env.SAFETY_REGISTERED_SEARCH_LOG = join(dir, 'log.jsonl');
  try {
    const refuse = makeLinkReadFactory({ fetchImpl: member, codes: verified, run: async () => { throw Object.assign(Error('REQUESTER_NOT_REGISTERED'), { code: 'REQUESTER_NOT_REGISTERED' }); } }).create(ctx('43'));
    await assert.rejects(refuse.execute('1', { url: 'https://t.me/c/1754361256/5964' }), /REQUESTER_NOT_REGISTERED/);
    const owner = makeLinkReadFactory({ fetchImpl: member, codes: verified, run: async p => ({ messages: p.scope.threadId === null ? [msg] : [] }) }).create(ctx());
    await owner.execute('1', { url: 'https://t.me/c/1754361256/5964' });
    const lines = readFileSync(process.env.SAFETY_REGISTERED_SEARCH_LOG, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).senderId, '43');
  } finally { delete process.env.SAFETY_REGISTERED_SEARCH_LOG; rmSync(dir, { recursive: true, force: true }); }
});

test('requesters without a numeric Telegram id get no tool', () => {
  assert.equal(makeLinkReadFactory({ run: async () => ({}) }).create(ctx('abc')), null);
  assert.equal(makeLinkReadFactory({ run: async () => ({}) }).create(ctx('')), null);
});

test('two-week rule: only a readable date within 14 days counts as recent (DRO 2026-11-12)', () => {
  const now = Date.UTC(2026, 10, 12, 16, 0, 0), day = 86400000;
  assert.equal(recentEnough(new Date(now - 13 * day).toISOString(), now), true);
  assert.equal(recentEnough(Math.floor((now - 2 * day) / 1000), now), true);
  assert.equal(recentEnough(now - 15 * day, now), false);
  assert.equal(recentEnough(new Date(now - 15 * day).toISOString(), now), false);
  for (const bad of ['t', '', null, undefined, 0, now + 2 * day]) assert.equal(recentEnough(bad, now), false);
});

test('a named owner opens a recent link in another group with no PIN; an old one still asks (DRO 2026-11-12)', async () => {
  const asked = [], codes = { require: async ({ owners, purpose }) => { asked.push(purpose); return owners[0]; } };
  const read = stamp => makeLinkReadFactory({ fetchImpl: member, codes, run: async () => ({ messages: [{ ...msg, timestamp: stamp }] }) }).create(ctx())
    .execute('1', { url: 'https://t.me/c/1754361256/5964' });
  const recent = await read(new Date(Date.now() - 3 * 86400000).toISOString());
  assert.equal(recent.details.body, 'hello'); assert.equal(asked.length, 0);
  const old = await read(new Date(Date.now() - 30 * 86400000).toISOString());
  assert.equal(old.details.body, 'hello'); assert.equal(asked.length, 1);
});
