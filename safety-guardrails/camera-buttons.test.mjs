import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerCameraButtons, camerasAnsweredByBot } from './camera-buttons.mjs';

// Tests never read the live switches file.
process.env.CAMERA_BUTTONS_SWITCHES_FILE = path.join(os.tmpdir(), 'camera-buttons-no-switches.json');

test('with CAMERA_BUTTONS=bot the handler is not registered (the Alfred bot answers)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camera-switch-'));
  const file = path.join(dir, 'switches.json');
  let registered = 0;
  const api = { config: {}, registerInteractiveHandler: () => { registered += 1; } };
  assert.equal(camerasAnsweredByBot(file), false);              // no file: OpenClaw answers
  fs.writeFileSync(file, JSON.stringify({ CAMERA_BUTTONS: 'off' }));
  registerCameraButtons(api, { answeredByBot: () => camerasAnsweredByBot(file) });
  assert.equal(registered, 1);
  fs.writeFileSync(file, JSON.stringify({ CAMERA_BUTTONS: 'bot' }));
  registerCameraButtons(api, { answeredByBot: () => camerasAnsweredByBot(file) });
  assert.equal(registered, 1);
  fs.writeFileSync(file, '{broken');
  assert.equal(camerasAnsweredByBot(file), false);              // unreadable: OpenClaw keeps answering
  fs.rmSync(dir, { recursive: true, force: true });
});

function setup(event) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camera-buttons-'));
  const stills = [0, 1].map((i) => { const f = path.join(dir, `e1-${i}.jpg`); fs.writeFileSync(f, 'jpg'); return f; });
  const video = path.join(dir, 'e1-followup.mp4'); fs.writeFileSync(video, 'mp4');
  fs.writeFileSync(path.join(dir, 'e1.json'), JSON.stringify({ id: 'e1', chat: '-1001', messageId: 50, stills, video, time: 1000, videoStartedAt: 1070, ...event }));
  const calls = [];
  let handler;
  registerCameraButtons({ config: { channels: { telegram: { botToken: 'test-token' } } }, registerInteractiveHandler: (s) => { assert.equal(s.namespace, 'imou'); handler = s.handler; } },
    { eventsDir: dir, fetchImpl: async (url, o) => { calls.push({ method: url.split('/').pop(), body: o.body }); return { json: async () => ({ ok: true }) }; } });
  const tap = (payload, over = {}) => handler({ accountId: 'default', callbackId: 'cb', threadId: 1, callback: { payload, chatId: '-1001', messageId: 50 }, ...over });
  return { dir, calls, tap };
}

test('Photos sends the event pictures once, quietly, as a reply under the post', async () => {
  const { dir, calls, tap } = setup();
  assert.deepEqual(await tap('p:e1'), { handled: true });
  const send = calls.find((c) => c.method === 'sendMediaGroup');
  assert.ok(send);
  assert.equal(send.body.get('chat_id'), '-1001');
  assert.equal(JSON.parse(send.body.get('reply_parameters')).message_id, 50);
  assert.equal(send.body.get('disable_notification'), 'true');
  assert.equal(send.body.get('message_thread_id'), null);
  assert.equal(JSON.parse(send.body.get('media')).length, 2);
  // A second tap posts nothing more.
  await tap('p:e1');
  assert.equal(calls.filter((c) => c.method === 'sendMediaGroup').length, 1);
  assert.match(JSON.parse(calls.at(-1).body).text, /already posted/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Video sends the saved recording and says how long after the alert it was taken', async () => {
  const { dir, calls, tap } = setup();
  await tap('v:e1');
  const send = calls.find((c) => c.method === 'sendVideo');
  assert.match(send.body.get('caption'), /^Live view recorded 70 seconds after the /);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a button on another post, an unknown event or a bad payload sends nothing', async () => {
  const { dir, calls, tap } = setup();
  await tap('p:e1', { callback: { payload: 'p:e1', chatId: '-1001', messageId: 51 } });
  await tap('p:missing');
  await tap('p:../../etc');
  assert.equal(calls.filter((c) => /^send/.test(c.method)).length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a video still being recorded asks for another tap instead of failing', async () => {
  const { dir, calls, tap } = setup({ video: '/nonexistent/x.mp4', videoStartedAt: Math.floor(Date.now() / 1000) - 5 });
  await tap('v:e1');
  assert.equal(calls.filter((c) => c.method === 'sendVideo').length, 0);
  assert.match(JSON.parse(calls.at(-1).body).text, /still recording/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Save vehicle adds the look to the known list once and removes its button', async () => {
  const { dir, calls, tap } = setup({ vehicleLook: 'white pickup truck' });
  // setup() registers with the default known file, so register again with a temp one.
  const knownFile = path.join(dir, 'known.json');
  fs.writeFileSync(knownFile, JSON.stringify([{ name: 'The Chevy', looks: 'silver Chevrolet pickup truck' }]));
  let handler; const sent = [];
  registerCameraButtons({ config: { channels: { telegram: { botToken: 't' } } }, registerInteractiveHandler: (s) => { handler = s.handler; } },
    { eventsDir: dir, knownFile, fetchImpl: async (url, o) => { sent.push({ method: url.split('/').pop(), body: o.body }); return { json: async () => ({ ok: true }) }; } });
  const go = () => handler({ accountId: 'default', callbackId: 'cb', callback: { payload: 's:e1', chatId: '-1001', messageId: 50 } });
  await go();
  assert.deepEqual(JSON.parse(fs.readFileSync(knownFile, 'utf8')).map((k) => k.name), ['The Chevy', 'The white pickup truck']);
  const edit = sent.find((c) => c.method === 'editMessageReplyMarkup');
  assert.deepEqual(JSON.parse(edit.body).reply_markup.inline_keyboard[0].map((b) => b.text), ['Photos', 'Video']);
  await go();
  assert.equal(JSON.parse(fs.readFileSync(knownFile, 'utf8')).length, 2);
  assert.equal(calls.length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});
