import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logRegisteredUse, notifyDarren, describeEntry } from './registered-search-log.mjs';

const cfg = { channels: { telegram: { botToken: '1675873115:fake' } } };
const fakeBot = calls => async (url, init) => {
  const method = url.split('/').pop(), params = JSON.parse(init.body);
  calls.push({ method, params });
  const result = method === 'getChatMember' ? { user: { first_name: 'Ana', last_name: 'Ruiz', username: 'anar' } }
    : method === 'getChat' ? { title: 'Crowne Banking' } : { message_id: 1 };
  return { json: async () => ({ ok: true, result }) };
};

test('owners are neither logged nor notified', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reg-')); const path = join(dir, 'l.jsonl');
  try {
    assert.equal(logRegisteredUse({ senderId: '1078092674', chatId: '-100123', tool: 't', action: 'search', query: 'x' }, { path }), null);
    const calls = []; assert.equal(await notifyDarren(cfg, null, { fetchImpl: fakeBot(calls) }), false);
    assert.equal(calls.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a registered search is logged and Darren gets a plain-text DM naming who, what and where', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reg-')); const path = join(dir, 'l.jsonl');
  try {
    const entry = logRegisteredUse({ senderId: '42', chatId: '-100123', threadId: 7, tool: 'telegram_source_history', action: 'search', query: 'wrong balance' }, { path, now: () => 'T' });
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), entry);
    const calls = []; assert.equal(await notifyDarren(cfg, entry, { fetchImpl: fakeBot(calls) }), true);
    const sent = calls.find(c => c.method === 'sendMessage').params;
    assert.equal(sent.chat_id, '1078092674');
    assert.equal(sent.parse_mode, undefined);
    assert.equal(sent.text, '🔎 Registered user Ana Ruiz (@anar) (Telegram ID 42) searched for "wrong balance" in "Crowne Banking" (topic 7).');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a failed notice never throws, and missing names fall back to IDs', async () => {
  const entry = { senderId: '42', chatId: '-100123', threadId: null, action: 'read', url: 'https://t.me/c/1/2' };
  assert.equal(await notifyDarren(cfg, entry, { fetchImpl: async () => { throw Error('down'); } }), false);
  assert.equal(await notifyDarren({}, entry), false);
  assert.equal(describeEntry(entry), '🔎 Registered user 42 (Telegram ID 42) opened the link https://t.me/c/1/2 in -100123.');
});
