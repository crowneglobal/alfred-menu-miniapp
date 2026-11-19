import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createReminderPolls, pollCommand, validPoll } from './polls.mjs';

const JOB = '6173c29e-33ff-40c8-99fa-06effd2319a7';
function world(config, sendImpl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polls-'));
  const file = path.join(dir, 'polls.json'); fs.writeFileSync(file, JSON.stringify(config));
  const sent = []; let clock = 1000;
  const polls = createReminderPolls({ file, tapLog: path.join(dir, 'taps.jsonl'), now: () => clock,
    send: sendImpl ?? (async args => { sent.push(args); }) });
  return { polls, sent, tick: ms => { clock += ms; }, taps: () => fs.existsSync(path.join(dir, 'taps.jsonl')) ? fs.readFileSync(path.join(dir, 'taps.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) : [] };
}
const poll = { question: "Kayla's address: where are we?", options: ['Got it', 'Asked, waiting', 'Not asked yet', 'Blocked'] };

test('a reminder with a poll gets one named, silent poll in its own chat and topic', async () => {
  const w = world({ [JOB]: poll });
  await w.polls.onAccepted({ jobId: JOB, chatId: '-1001534697391', threadId: 1 });
  assert.deepEqual(w.sent, [['message', 'poll', '--channel', 'telegram', '--target', '-1001534697391', '--poll-question', poll.question,
    '--poll-option', 'Got it', '--poll-option', 'Asked, waiting', '--poll-option', 'Not asked yet', '--poll-option', 'Blocked', '--poll-public', '--silent', '--json']]);
  await w.polls.onAccepted({ jobId: JOB, chatId: '-1001534697391', threadId: 1 });      // same occurrence reported twice
  assert.equal(w.sent.length, 1);
  w.tick(3 * 86400000);
  await w.polls.onAccepted({ jobId: JOB, chatId: '-1001534697391', threadId: 1 });      // next occurrence
  assert.equal(w.sent.length, 2);
  assert.deepEqual(w.taps().map(t => t.action), ['poll_sent', 'poll_sent']);
});

test('a forum topic other than General is addressed; reminders without a poll send nothing', async () => {
  assert.deepEqual(pollCommand(poll, { chatId: '-100', threadId: 745 }).slice(-2), ['--thread-id', '745']);
  const w = world({ [JOB]: poll });
  await w.polls.onAccepted({ jobId: '9302a454-0000-4000-8000-000000000000', chatId: '-100', threadId: 1 });
  await w.polls.onAccepted({ jobId: 'not-an-id', chatId: '-100' });
  assert.equal(w.sent.length, 0);
});

test('bad poll data is ignored; a failed send is logged and can be retried', async () => {
  for (const bad of [null, {}, { question: 'x', options: ['only one'] }, { question: '', options: ['a', 'b'] }, { ...poll, enabled: false }, { question: 'q', options: ['a', 'b'.repeat(101)] }])
    assert.equal(validPoll(bad), null);
  let fail = true;
  const w = world({ [JOB]: poll }, async () => { if (fail) throw new Error('gateway busy'); });
  assert.deepEqual(await w.polls.onAccepted({ jobId: JOB, chatId: '-100', threadId: 1 }), { sent: false });
  fail = false;
  assert.deepEqual(await w.polls.onAccepted({ jobId: JOB, chatId: '-100', threadId: 1 }), { sent: true });
  assert.deepEqual(w.taps().map(t => t.action), ['poll_failed', 'poll_sent']);
});
