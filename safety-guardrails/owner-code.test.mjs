import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPinStore, createOwnerAuth, makePinCommands, requireOwnerCode, effectiveRequester, makeRetryHandler, registerOwnerCode, ANONYMOUS_ADMIN_ID, TIMEOUT_TEXT } from './owner-code.mjs';
import { makeAccountHistoryFactory } from './account-history-tool.mjs';
import { makeLinkReadFactory } from './link-read-tool.mjs';
import { makeSourceHistoryFactory } from './source-history-tool.mjs';

// #137A: test reads must never append fake senders to the real registered-search log.
process.env.SAFETY_REGISTERED_SEARCH_LOG ??= join(mkdtempSync(join(tmpdir(), 'reg-log-')), 'log.jsonl');
const cfg = { channels: { telegram: { botToken: '1675873115:fake' } } };
const GROUP = '-1003977652388', DARREN = '1078092674';
const fakeBot = (calls, admins = [DARREN, '555']) => async (url, init) => {
  const method = url.split('?')[0].split('/').pop(), params = init?.body ? JSON.parse(init.body) : {};
  calls.push({ method, params });
  const result = method === 'getChatAdministrators' ? admins.map(a => ({ user: { id: Number(a) } })) : method === 'getChat' ? { type: 'supergroup', title: 'Linked History Group' } : { message_id: 1 };
  return { json: async () => ({ ok: true, result }) };
};
const clock = () => { let t = 1_000_000; return { now: () => t, add: ms => { t += ms; } }; };
const noteSource = (auth, { chatId = GROUP, threadId = null, senderId = DARREN, senderName = 'Darren', text = 'Find the original website request', messageId = '122', chatName = 'History Requests', topicName } = {}) =>
  auth.noteInbound({ chatId, threadId, senderId, senderName, text, messageId, chatName, topicName });
const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock(), calls = [];
  const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
  const auth = createOwnerAuth({ pins, fetchImpl: fakeBot(calls), now: c.now, waitMs: 0 });
  noteSource(auth);
  const [pin, setpin] = makePinCommands({ auth });
  return { dir, c, calls, pins, auth, pin, setpin, done: () => rmSync(dir, { recursive: true, force: true }) };
};
const dm = (sender, args) => ({ senderId: sender, args, sessionKey: `agent:main:telegram:direct:${sender}`, commandBody: '', channel: 'telegram', isAuthorizedSender: true });
const inGroup = (sender, args) => ({ senderId: sender, args, sessionKey: `agent:main:telegram:group:${GROUP}`, commandBody: '', channel: 'telegram', isAuthorizedSender: true });
const ctxFor = (sender, chat = GROUP) => ({ agentId: 'main', requesterSenderId: sender, assertInvocationCurrent() {}, trigger: 'user', config: cfg,
  sessionKey: chat.startsWith('-') ? `agent:main:telegram:group:${chat}` : `agent:main:telegram:direct:${chat}`, messageChannel: 'telegram', agentAccountId: 'default',
  deliveryContext: { channel: 'telegram', to: `telegram:${chat}`, accountId: 'default' } });
const loadNative = async () => ({ inspectAccount: () => ({ enabled: true, configured: true, accountId: 'default', token: '1675873115:fake', config: {} }) });
const fakeRun = runs => async p => { runs.push(p); return { ownerId: Number(p.scope.senderId), botUserId: 1675873115, messages: [], examinedCount: 0, hasMore: false }; };

test('setpin stores only a hash, private file, and refuses groups and non-owners', async () => {
  const t = setup();
  try {
    assert.match((await t.setpin.handler(inGroup(DARREN, '482913'))).text, /Never set your PIN in a group/);
    assert.match((await t.setpin.handler(dm('42', '482913'))).text, /only for Alfred’s owners/);
    assert.match((await t.setpin.handler(dm(DARREN, '12'))).text, /6 to 12 digits/);
    assert.match((await t.setpin.handler(dm(DARREN, '482913'))).text, /PIN saved/);
    const raw = readFileSync(join(t.dir, 'pins.json'), 'utf8');
    assert.equal(raw.includes('482913'), false);
    assert.equal(statSync(join(t.dir, 'pins.json')).mode & 0o777, 0o600);
    assert.match((await t.setpin.handler(dm(DARREN, '999999'))).text, /old PIN and your new PIN/, 'changing needs the old PIN');
    assert.match((await t.setpin.handler(dm(DARREN, '000000 999999'))).text, /Old PIN is wrong/);
    assert.match((await t.setpin.handler(dm(DARREN, '482913 777777'))).text, /PIN saved/);
    assert.equal(t.pins.check(DARREN, '777777'), 'ok');
  } finally { t.done(); }
});

test('search everything waits for /pin in the private chat, then runs once per grant window', async () => {
  const t = setup(), runs = [];
  try {
    t.pins.set(DARREN, '482913');
    const tool = makeAccountHistoryFactory({ run: fakeRun(runs), loadNative, codes: t.auth, codeDeps: { fetchImpl: fakeBot(t.calls) } }).create(ctxFor(DARREN));
    await assert.rejects(tool.execute('1', { action: 'search', query: 'peterbilt' }), /OWNER_PIN_REQUIRED/);
    assert.equal(runs.length, 0);
    const prompt = t.calls.find(c => c.method === 'sendMessage').params;
    assert.equal(prompt.chat_id, DARREN); assert.doesNotMatch(prompt.text, /482913/, 'the prompt carries no secret');
    assert.equal(prompt.disable_notification, false, 'private PIN prompt explicitly requests normal Telegram notification');
    assert.equal(prompt.parse_mode, 'HTML');
    assert.match(prompt.text, /Request: “Find the original website request”/);
    assert.match(prompt.text, /Source: <a href="[^"]+">History Requests/);
    assert.match(prompt.text, /href="https:\/\/t\.me\/c\/3977652388\/122"/);
    assert.match(prompt.text, /^Darren needs to review message history in <a href="https:\/\/t\.me\/c\/3977652388\/122">History Requests<\/a> please type your 6 digit pin\./);
    assert.doesNotMatch(prompt.text, />search everything for/, 'the internal access purpose is never presented as the group name');
    assert.doesNotMatch(prompt.text, /What.s your PIN|next private message|continues on its own/);
    assert.match((await t.pin.handler(inGroup(DARREN, '482913'))).text, /Never type your PIN in a group/);
    assert.equal(runs.length, 0);
    assert.match((await t.pin.handler(dm(DARREN, '000000'))).text, /Wrong PIN/);
    assert.match((await t.pin.handler(dm(DARREN, '482913'))).text, /Alfred is continuing: search everything/);
    await tool.execute('1', { action: 'search', query: 'peterbilt' });
    assert.equal(runs[0].scope.senderId, DARREN);
    t.c.add(61 * 60_000);
    await assert.rejects(tool.execute('1', { action: 'search', query: 'gilberth' }), /OWNER_PIN_REQUIRED/);
  } finally { t.done(); }
});

test('current-group all-author producer sends the source group title, never its internal access purpose', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock(), calls = [];
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    const auth = createOwnerAuth({ pins, fetchImpl: fakeBot(calls), now: c.now, waitMs: 0 });
    noteSource(auth, { senderName: 'DRO', text: 'Alfred find my arrows emojis i posted a while back for asim here',
      messageId: '85', chatName: 'Alfred DM Bot & Live History Requests' });
    const nativeLoader = async () => ({ inspectAccount: () => ({ enabled: true, configured: true, accountId: 'default', token: '1675873115:fake', config: {} }) });
    const tool = makeSourceHistoryFactory({ nativeLoader, codes: auth, createReader: async () => { throw Error('reader must not run before PIN'); } }).create(ctxFor(DARREN));
    await assert.rejects(tool.execute('85', { action: 'search', query: 'arrows emojis' }), /OWNER_PIN_REQUIRED/);
    const prompt = calls.find(x => x.method === 'sendMessage' && x.params.chat_id === DARREN).params;
    assert.match(prompt.text, /^DRO needs to review message history in <a href="https:\/\/t\.me\/c\/3977652388\/85">Alfred DM Bot &amp; Live<\/a> please type your 6 digit pin\./);
    assert.match(prompt.text, /Request: “Alfred find my arrows emojis i posted a while back for asim here”/);
    assert.doesNotMatch(prompt.text, /reading all authors in this|needs to read history in/);
    assert.equal(prompt.reply_markup.inline_keyboard[0][0].text, 'Reject');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('private history requests keep their exact DM text and direct source link', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock(), calls = [];
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    const auth = createOwnerAuth({ pins, fetchImpl: fakeBot(calls), now: c.now, waitMs: 0 });
    const handlers = {};
    registerOwnerCode({ on: (name, fn) => handlers[name] = fn, registerCommand() {} }, { auth });
    handlers.message_received({ content: 'Push this live and send a test sample', senderId: DARREN, messageId: '1086275' }, { channelId: 'telegram', conversationId: `telegram:${DARREN}` });
    await assert.rejects(auth.require({ chatId: DARREN, owners: [DARREN], purpose: 'testing history access' }, cfg), /OWNER_PIN_REQUIRED/);
    const prompt = calls.find(x => x.method === 'sendMessage').params;
    assert.match(prompt.text, /Request: “Push this live and send a test sample”/);
    assert.match(prompt.text, /Source: <a href="[^"]+">Private chat with Alfred/);
    assert.match(prompt.text, /href="tg:\/\/openmessage\?user_id=1675873115&amp;message_id=1086275"/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('production-shaped group metadata resolves the chat title and preserves an unnamed topic identity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock(), calls = [];
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    const auth = createOwnerAuth({ pins, fetchImpl: fakeBot(calls), now: c.now, waitMs: 0 });
    const handlers = {};
    registerOwnerCode({ on: (name, fn) => handlers[name] = fn, registerCommand() {} }, { auth });
    handlers.message_received({ content: 'Find the original website request', senderId: DARREN, threadId: 628, messageId: '122', metadata: { topicName: '' } }, { channelId: 'telegram', conversationId: `telegram:${GROUP}` });
    await assert.rejects(auth.require({ chatId: GROUP, threadId: 628, owners: [DARREN], purpose: 'testing history access' }, cfg), /OWNER_PIN_REQUIRED/);
    assert.deepEqual(calls.find(x => x.method === 'getChat').params, { chat_id: GROUP });
    const prompt = calls.find(x => x.method === 'sendMessage').params;
    assert.match(prompt.text, /Source: <a href="[^"]+">Linked History Group › Topic 628/);
    assert.match(prompt.text, /href="https:\/\/t\.me\/c\/3977652388\/628\/122"/);
    assert.match(prompt.text, /Request: “Find the original website request”/);
    assert.match(prompt.text, /^Darren needs to review message history in <a href="https:\/\/t\.me\/c\/3977652388\/628\/122">Linked History Group<\/a> please type your 6 digit pin\./);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('five wrong PINs lock entry for 15 minutes, and the lock survives a restart', async () => {
  const t = setup();
  try {
    t.pins.set(DARREN, '482913');
    for (let i = 0; i < 4; i++) assert.equal(t.pins.check(DARREN, '111111'), 'wrong');
    assert.equal(t.pins.check(DARREN, '111111'), 'locked');
    const reopened = createPinStore({ path: join(t.dir, 'pins.json'), now: t.c.now });
    assert.equal(reopened.check(DARREN, '482913'), 'locked');
    t.c.add(16 * 60_000);
    assert.equal(reopened.check(DARREN, '482913'), 'ok');
  } finally { t.done(); }
});

test('no PIN set yet, anonymous admins, and groups without an owner admin', async () => {
  const t = setup();
  try {
    await assert.rejects(t.auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'p' }, cfg), /OWNER_PIN_NOT_SET/);
    t.pins.set(DARREN, '482913');
    const bound = { chatId: GROUP, senderId: ANONYMOUS_ADMIN_ID };
    await assert.rejects(effectiveRequester(bound, cfg, t.auth, { fetchImpl: fakeBot([]) }), /OWNER_PIN_REQUIRED/);
    await t.pin.handler(dm(DARREN, '482913'));
    assert.equal(await effectiveRequester(bound, cfg, t.auth, { fetchImpl: fakeBot([]) }), DARREN);
    await assert.rejects(requireOwnerCode({ requester: ANONYMOUS_ADMIN_ID, chatId: '-100999', purpose: 'p' }, cfg, t.auth, { fetchImpl: fakeBot([], ['555']), roleOf: async () => 'member' }), /OWNER_PIN_UNAVAILABLE/);
  } finally { t.done(); }
});

test('links: owners need the PIN, registered users read as themselves without one', async () => {
  const t = setup(), runs = [];
  try {
    t.pins.set(DARREN, '482913');
    const member = async (url, init) => url.includes('getChat?') ? { json: async () => ({ ok: true, result: { type: 'supergroup', title: 'Linked History Group' } }) } : fakeBot(t.calls)(url, init);
    const run = async p => { runs.push(p); return { messages: [{ messageId: 5, chatId: '-1001754361256', senderId:p.scope.senderId, body: 'x' }] }; };
    const owner = makeLinkReadFactory({ fetchImpl: member, codes: t.auth, run }).create(ctxFor(DARREN));
    await assert.rejects(owner.execute('1', { url: 'https://t.me/c/1754361256/5' }), /OWNER_PIN_REQUIRED/);
    const linkPrompt = t.calls.find(c => c.method === 'sendMessage').params.text;
    assert.match(linkPrompt, /Request: “Find the original website request”/);
    assert.match(linkPrompt, /Source: <a href="[^"]+">History Requests/);
    assert.match(linkPrompt, /Source: <a href=/);
    assert.match(linkPrompt, /Darren needs to review message history in <a href="https:\/\/t\.me\/c\/1754361256\/5">Linked History Group<\/a> please type your 6 digit pin\./);
    const user = makeLinkReadFactory({ fetchImpl: member, codes: t.auth, run }).create(ctxFor('42'));
    await user.execute('1', { url: 'https://t.me/c/1754361256/5' });
    assert.equal(runs.length, 1); assert.equal(runs[0].scope.senderId, '42');
  } finally { t.done(); }
});

test('existing-PIN prompt uses the requestor and linked short target; Reject is recipient and request bound', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock(), calls = [], edits = [], replies = [];
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    let auth, tapped = false, payload;
    const handler = ctx => makeRetryHandler({ auth })(ctx);
    const sleep = async ms => {
      c.add(ms);
      if (tapped) return;
      tapped = true;
      const prompt = calls.find(x => x.method === 'sendMessage' && x.params.chat_id === DARREN).params;
      const button = prompt.reply_markup.inline_keyboard[0][0];
      payload = button.callback_data.slice('sgpin:'.length);
      assert.equal(button.text, 'Reject');
      const context = (senderId, chatId = DARREN) => ({ callback: { payload }, senderId, callbackMessage: { chatId },
        respond: { reply: async p => replies.push(p), editMessage: async p => edits.push(p) } });
      assert.deepEqual(await handler(context('42')), { handled: true }, 'another sender cannot reject it');
      assert.match(replies.at(-1).text, /not for you/);
      assert.deepEqual(await handler(context(DARREN, '6623841750')), { handled: true }, 'another private chat cannot reject it');
      assert.match(replies.at(-1).text, /not for you/);
      assert.deepEqual(await handler(context(DARREN)), { handled: true });
      assert.match(edits.at(-1).text, /Rejected\. Nothing was read/);
    };
    auth = createOwnerAuth({ pins, fetchImpl: fakeBot(calls), now: c.now, waitMs: 5_000, sleep });
    noteSource(auth, { senderName: 'DRO' });
    await assert.rejects(auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'opening linked history',
      targetGroupTitle: 'Alfred DM Bot & Live Extended', targetUrl: 'https://t.me/c/1674795562/1142/1281' }, cfg), /OWNER_PIN_REJECTED/);
    const prompt = calls.find(x => x.method === 'sendMessage' && x.params.chat_id === DARREN).params;
    assert.match(prompt.text, /^DRO needs to review message history in <a href="https:\/\/t\.me\/c\/1674795562\/1142\/1281">Alfred DM Bot &amp; Live<\/a> please type your 6 digit pin\./);
    assert.equal(prompt.disable_notification, false);
    assert.equal(auth.grantFor(GROUP, [DARREN]), null, 'reject never grants access');
    assert.equal(calls.some(x => x.method === 'editMessageText' && x.params.text === 'PIN request rejected. Nothing was read.'), true);
    const stale = await handler({ callback: { payload }, senderId: DARREN, callbackMessage: { chatId: DARREN },
      respond: { editMessage: async p => edits.push(p) } });
    assert.deepEqual(stale, { handled: true }); assert.match(edits.at(-1).text, /no longer waiting/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Reject clears only its matching request while another waiting request can still unlock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock(), calls = [], sleepers = [];
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    const auth = createOwnerAuth({ pins, fetchImpl: fakeBot(calls), now: c.now, waitMs: 5_000,
      sleep: async () => new Promise(resolve => sleepers.push(resolve)) });
    noteSource(auth);
    const first = auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'first history request' }, cfg);
    for(let i=0;i<10&&!sleepers.length;i++)await new Promise(resolve=>setImmediate(resolve));
    const second = auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'second history request' }, cfg);
    for(let i=0;i<10&&sleepers.length<2;i++)await new Promise(resolve=>setImmediate(resolve));
    assert.equal(sleepers.length, 2, 'both requests are independently waiting');
    const prompt = calls.find(x => x.method === 'sendMessage' && x.params.chat_id === DARREN).params;
    const payload = prompt.reply_markup.inline_keyboard[0][0].callback_data.slice('sgpin:'.length);
    assert.deepEqual(auth.rejectTap({ id: payload.split(':')[1], senderId: DARREN, chatId: DARREN }), { ok: true });
    assert.match(auth.privateReply(DARREN, '482913').text, /PIN accepted.*continuing/);
    for(const release of sleepers.splice(0))release();
    await assert.rejects(first, /OWNER_PIN_REJECTED/);
    assert.equal(await second, DARREN, 'the other request was preserved and unlocked');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#137A: a link to another topic of the SAME group never asks for the PIN; anonymous admins still must prove who they are', async () => {
  const t = setup(), runs = [];
  try {
    t.pins.set(DARREN, '482913');
    const member = async (url, init) => url.includes('getChat?') ? { json: async () => ({ ok: true, result: { type: 'supergroup' } }) } : fakeBot(t.calls)(url, init);
    const run = async p => { runs.push(p); return { messages: [{ messageId: 738, chatId: GROUP, threadId: 628, senderId: DARREN, body: 'x' }] }; };
    const same = `https://t.me/c/${GROUP.slice(4)}/628/738`;
    const out = await makeLinkReadFactory({ fetchImpl: member, codes: t.auth, run }).create(ctxFor(DARREN)).execute('1', { url: same });
    assert.equal(out.details.messageId, 738); assert.equal(runs[0].scope.senderId, DARREN); assert.equal(runs[0].scope.threadId, 628);
    assert.equal(t.calls.filter(c => c.method === 'sendMessage').length, 0, 'no PIN prompt for a same-group link');
    await assert.rejects(makeLinkReadFactory({ fetchImpl: member, codes: t.auth, run }).create(ctxFor(ANONYMOUS_ADMIN_ID)).execute('1', { url: same }), /OWNER_PIN_REQUIRED/);
  } finally { t.done(); }
});

test('plain private PIN setup is claimed by code, never echoed or passed to model; group cannot supply it',async()=>{
 const t=setup();try{
  await assert.rejects(t.auth.require({chatId:GROUP,owners:[DARREN],purpose:'history'},cfg),/OWNER_PIN_NOT_SET/);
  const prompt=t.calls.find(c=>c.method==='sendMessage').params.text;assert.match(prompt,/Request: “Find the original website request”/);assert.match(prompt,/href="https:\/\/t\.me\/c\/3977652388\/122"/);assert.match(prompt,/^To keep your history private, pick a PIN of 6 to 12 numbers and just send it to me as your next message\./);assert.doesNotMatch(prompt,/\/setpin|\/pin|What.s your PIN|continues on its own/);
  const handlers={};const {registerOwnerCode}=await import('./owner-code.mjs');registerOwnerCode({on:(n,f)=>handlers[n]=f,registerCommand(){}},{auth:t.auth,fetchImpl:fakeBot(t.calls),readConfig:()=>cfg,editOwnPinMessage:async()=>false});
  let queued;const c={dispatcher:{sendFinalReply:p=>{queued=p;return true}},recordProcessed(){},markIdle(){}};
  const e={sessionKey:`agent:main:telegram:direct:${DARREN}`,ctx:{SessionKey:`agent:main:telegram:direct:${DARREN}`,SenderId:DARREN,AccountId:'default',Provider:'telegram',InboundAccessAuthorized:true,Body:'482913'}};
  assert.equal(await handlers.reply_dispatch({...e,sessionKey:`agent:main:telegram:group:${GROUP}`,ctx:{...e.ctx,SessionKey:`agent:main:telegram:group:${GROUP}`}},c),undefined);assert.equal(t.pins.has(DARREN),false);
  const result=await handlers.reply_dispatch(e,c);assert.equal(result.handled,true);assert.equal(result.queuedFinal,true);assert.match(queued.text,/Your PIN is set/);assert.doesNotMatch(queued.text,/482913/);assert.equal(t.auth.grantFor(GROUP,[DARREN]),DARREN);
 }finally{t.done();}
});

test('#398A: a PIN timeout is one line plus a Send again button that re-submits the owner request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock(), calls = [];
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    const auth = createOwnerAuth({ pins, fetchImpl: fakeBot(calls), now: c.now, waitMs: 5_000, sleep: async ms => c.add(ms) });
    // The owner's request arrived in topic 7 of the group before the tool asked for the PIN.
    const handlers = {}, registered = [];
    registerOwnerCode({ on: (n, f) => handlers[n] = f, registerCommand() {}, registerInteractiveHandler: h => registered.push(h) }, { auth });
    handlers.message_received({ content: 'Alfred move all the history here over to Taller Medidor', senderId: DARREN, threadId: 7, messageId: '122', metadata: { channelName: 'History Requests', topicName: 'Taller Medidor' } }, { channelId: 'telegram', conversationId: `telegram:${GROUP}` });
    handlers.message_received({ content: '/pin 482913', senderId: DARREN, threadId: 7 }, { channelId: 'telegram', conversationId: `telegram:${GROUP}` });
    await assert.rejects(auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'p', threadId: 7 }, cfg), /OWNER_PIN_TIMEOUT.*exactly these words and nothing else: PIN timed out\. Tap Send again/);
    const privatePrompt = calls.find(x => x.method === 'sendMessage' && x.params.chat_id === DARREN).params;
    assert.match(privatePrompt.text, /Request: “Alfred move all the history here over to Taller Medidor”/);
    assert.match(privatePrompt.text, /Source: <a href="[^"]+">History Requests › Taller Medidor/);
    assert.match(privatePrompt.text, /href="https:\/\/t\.me\/c\/3977652388\/7\/122"/);
    const notice = calls.find(x => x.method === 'sendMessage' && x.params.chat_id === GROUP).params;
    assert.equal(notice.message_thread_id, 7, 'waiting notice lands in the request topic');
    const edit = calls.find(x => x.method === 'editMessageText');
    assert.equal(edit.params.text, TIMEOUT_TEXT);
    assert.equal(edit.params.message_id, 1, 'the waiting notice itself becomes the timeout line');
    const button = edit.params.reply_markup.inline_keyboard[0][0];
    assert.equal(button.text, 'Send again'); assert.match(button.callback_data, /^sgpin:r:[0-9a-f]{8}$/);
    assert.equal(registered[0].namespace, 'sgpin');
    const handler = makeRetryHandler({ auth }), payload = button.callback_data.slice('sgpin:'.length), edits = [];
    const tapCtx = (sender) => ({ callback: { payload }, senderId: sender, callbackMessage: { chatId: GROUP, messageId: 1 }, respond: { reply: async p => edits.push(p), editMessage: async p => edits.push(p) } });
    const stranger = await handler(tapCtx('42'));
    assert.equal(stranger.submitText, undefined); assert.match(edits.at(-1).text, /Only Darren or Fio/);
    const tap = await handler(tapCtx(DARREN));
    assert.deepEqual(tap, { handled: true, submitText: 'Alfred move all the history here over to Taller Medidor' }, 'the PIN message is never the resubmitted text');
    assert.match(edits.at(-1).text, /Sent again/);
    const again = await handler(tapCtx(DARREN));
    assert.equal(again.submitText, undefined); assert.match(edits.at(-1).text, /expired/);
    assert.deepEqual(await handler({ callback: { payload: 'z:1' } }), { handled: false });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a PIN prompt is not sent when its original source cannot be verified', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock(), calls = [];
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    const auth = createOwnerAuth({ pins, fetchImpl: fakeBot(calls), now: c.now, waitMs: 5_000, sleep: async ms => c.add(ms) });
    await assert.rejects(auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'p' }, cfg), /OWNER_PIN_PROVENANCE_UNAVAILABLE/);
    await assert.rejects(auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'p' }, cfg), /OWNER_PIN_PROVENANCE_UNAVAILABLE/, 'missing provenance never leaves a silent pending request');
    assert.equal(calls.some(x => x.method === 'sendMessage'), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('hidden admin lists: an owner who is creator by their own account can unlock an anonymous request', async () => {
  const t = setup();
  try {
    t.pins.set(DARREN, '482913');
    const asked = [];
    const roleOf = async (id, chat) => { asked.push([id, chat]); return id === DARREN ? 'creator' : 'none'; };
    const deps = { fetchImpl: fakeBot([], []), roleOf };
    await assert.rejects(requireOwnerCode({ requester: ANONYMOUS_ADMIN_ID, chatId: GROUP, purpose: 'p' }, cfg, t.auth, deps), /OWNER_PIN_REQUIRED/);
    assert.deepEqual(asked.map(a => a[1]), [GROUP, GROUP]);
    await t.pin.handler(dm(DARREN, '482913'));
    assert.equal(await requireOwnerCode({ requester: ANONYMOUS_ADMIN_ID, chatId: GROUP, purpose: 'p' }, cfg, t.auth, deps), DARREN);
  } finally { t.done(); }
});

test('11D: a request waits for the PIN and continues by itself once it is entered privately', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock(), calls = [];
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    let auth;
    let ticks = 0;
    const sleep = async ms => { c.add(ms); if (++ticks === 3) auth.privateReply(DARREN, '482913'); };
    auth = createOwnerAuth({ pins, fetchImpl: fakeBot(calls), now: c.now, waitMs: 180_000, sleep });
    noteSource(auth);
    const owner = await auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'search everything for "peterbilt"' }, cfg);
    assert.equal(owner, DARREN);
    const sent = calls.filter(x => x.method === 'sendMessage').map(x => x.params.chat_id);
    assert.deepEqual(sent, [DARREN, GROUP], 'private PIN prompt, then a waiting notice in the group');
    assert.equal(calls.find(x => x.params.chat_id === DARREN).params.disable_notification, false, 'private PIN prompt requests a normal push notification');
    assert.doesNotMatch(calls.find(x => x.params.chat_id === GROUP).params.text, /\d{6}/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('11D: no PIN within the wait means a clear timeout and nothing read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock();
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    const auth = createOwnerAuth({ pins, fetchImpl: fakeBot([]), now: c.now, waitMs: 5_000, sleep: async ms => c.add(ms) });
    noteSource(auth);
    await assert.rejects(auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'p' }, cfg), /OWNER_PIN_TIMEOUT/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a PIN sent as a private message is handled by code and deleted from the chat', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock(), calls = [];
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    const auth = createOwnerAuth({ pins, fetchImpl: fakeBot(calls), now: c.now, waitMs: 0 });
    noteSource(auth);
    await assert.rejects(auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'p' }, cfg), /OWNER_PIN_REQUIRED/);
    let hook;
    // api.config without a bot token (as live): the token must come from the config file instead.
    const api = { config: {}, on: (name, fn) => { if (name === 'reply_dispatch') hook = fn; } };
    const { registerOwnerCode } = await import('./owner-code.mjs');
    const edits = [];
    registerOwnerCode(api, { auth, fetchImpl: fakeBot(calls), readConfig: () => cfg, editOwnPinMessage: async (o, h, t) => { edits.push({ o, h, t }); return true; } });
    const replies = [];
    const n = { SenderId: DARREN, InboundAccessAuthorized: true, AccountId: 'default', OriginatingChannel: 'telegram', ChatType: 'direct', From: `telegram:${DARREN}`, To: `telegram:${DARREN}`, BodyForCommands: '482913', RawBody: '482913', Body: '482913', MessageSid: '9001', SessionKey: `agent:main:telegram:direct:${DARREN}` };
    const out = await hook({ ctx: n }, { dispatcher: { sendFinalReply: r => { replies.push(r); return true; } } });
    assert.equal(out?.handled, true); assert.equal(out.queuedFinal, false);
    await new Promise(r => setTimeout(r, 10));
    assert.equal(edits.length, 1); assert.equal(edits[0].o, DARREN); assert.equal(edits[0].h.length, 64);
    assert.doesNotMatch(edits[0].t, /482913/); assert.match(edits[0].t, /PIN accepted/);
    assert.equal(calls.some(x => x.method === 'deleteMessage'), false, 'edited, not deleted');
    // #164A: the rewritten PIN message is the only status; no second bot message repeating it.
    assert.equal(replies.length, 0, 'no duplicate PIN accepted reply');
    assert.equal(calls.some(x => x.method === 'sendMessage' && /couldn’t delete/.test(x.params.text)), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('one PIN unlocks the owner in every chat for 60 minutes, and survives a reload', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock();
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    const state = { pending: new Map(), expecting: new Map(), grants: new Map() };
    const a1 = createOwnerAuth({ pins, fetchImpl: fakeBot([]), now: c.now, waitMs: 0, state });
    noteSource(a1);
    await assert.rejects(a1.require({ chatId: GROUP, owners: [DARREN], purpose: 'group search' }, cfg), /OWNER_PIN_REQUIRED/);
    assert.equal(a1.privateReply(DARREN, '482913').text.startsWith('PIN accepted.'), true);
    const reloaded = createOwnerAuth({ pins, fetchImpl: fakeBot([]), now: c.now, waitMs: 0, state });
    noteSource(reloaded, { chatId: DARREN, messageId: '88', chatName: 'Private chat with Alfred' });
    assert.equal(await reloaded.require({ chatId: DARREN, owners: [DARREN], purpose: 'private search' }, cfg), DARREN, 'private chat, after reload');
    assert.equal(await reloaded.require({ chatId: GROUP, owners: [DARREN], purpose: 'group search' }, cfg), DARREN);
    c.add(61 * 60_000);
    await assert.rejects(reloaded.require({ chatId: DARREN, owners: [DARREN], purpose: 'p' }, cfg), /OWNER_PIN_REQUIRED/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('if the PIN message cannot be deleted, Alfred says so instead of claiming it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock(), calls = [];
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    const failingDelete = async (url, init) => url.endsWith('/deleteMessage') ? { json: async () => ({ ok: false, description: 'message can\'t be deleted' }) } : fakeBot(calls)(url, init);
    const auth = createOwnerAuth({ pins, fetchImpl: fakeBot(calls), now: c.now, waitMs: 0 });
    noteSource(auth);
    await assert.rejects(auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'p' }, cfg), /OWNER_PIN_REQUIRED/);
    let hook; const api = { config: cfg, on: (name, fn) => { if (name === 'reply_dispatch') hook = fn; } };
    const { registerOwnerCode } = await import('./owner-code.mjs');
    registerOwnerCode(api, { auth, fetchImpl: failingDelete, editOwnPinMessage: async () => false });
    const n = { SenderId: DARREN, InboundAccessAuthorized: true, AccountId: 'default', OriginatingChannel: 'telegram', SessionKey: `agent:main:telegram:direct:${DARREN}`, BodyForCommands: '482913', MessageSid: '77' };
    const replies = [];
    await hook({ ctx: n }, { dispatcher: { sendFinalReply: r => { replies.push(r); return true; } } });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(replies.length, 1, 'rewrite failed, so Alfred replies once'); assert.match(replies[0].text, /PIN accepted/);
    assert.doesNotMatch(replies[0].text, /482913|deleted your PIN/);
    assert.equal(calls.some(x => x.method === 'sendMessage' && /couldn’t delete your PIN message/.test(x.params.text)), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('P6: owners can read the full history of another chat, page by page, behind the PIN', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock(), runs = [];
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    const auth = createOwnerAuth({ pins, fetchImpl: fakeBot([]), now: c.now, waitMs: 0 });
    noteSource(auth);
    const run = async p => { runs.push(p); return { ownerId: Number(p.scope.senderId), botUserId: 1675873115, resolvedPeer: '-1002074550109',
      messages: [{ chatId: '-1002074550109', messageId: 10, body: 'a', inputPeer: { type: 'channel', id: '1', hash: '1' } }], examinedCount: 1, hasMore: true, nextOffset: { id: 10, rate: 0, peer: { type: 'channel', id: '1', hash: '1' } } }; };
    const tool = makeAccountHistoryFactory({ run, loadNative, codes: auth, codeDeps: { fetchImpl: fakeBot([]) } }).create(ctxFor(DARREN));
    await assert.rejects(tool.execute('1', { action: 'history' }), /HISTORY_NEEDS_ONE_CHAT/);
    await assert.rejects(tool.execute('1', { action: 'history', peer: '-1002074550109' }), /OWNER_PIN_REQUIRED/);
    auth.privateReply(DARREN, '482913');
    const out = (await tool.execute('1', { action: 'history', peer: '-1002074550109', limit: 1 })).details;
    assert.equal(runs[0].action, 'history'); assert.equal(runs[0].peer, '-1002074550109');
    assert.equal(out.messages.length, 1); assert.ok(out.nextCursor, 'more pages follow');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('L2/L3: normal private messages pass through while a PIN is awaited, and prompts are not repeated', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock(), calls = [];
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    const auth = createOwnerAuth({ pins, fetchImpl: fakeBot(calls), now: c.now, waitMs: 0 });
    noteSource(auth);
    noteSource(auth, { chatId: DARREN, messageId: '88', chatName: 'Private chat with Alfred' });
    await assert.rejects(auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'a' }, cfg), /OWNER_PIN_REQUIRED/);
    await assert.rejects(auth.require({ chatId: DARREN, owners: [DARREN], purpose: 'b' }, cfg), /OWNER_PIN_REQUIRED/);
    assert.equal(calls.filter(x => x.method === 'sendMessage' && x.params.chat_id === DARREN).length, 1, 'one prompt within 3 minutes');
    assert.equal(auth.privateReply(DARREN, 'Still running ?'), null, 'normal message is not swallowed');
    assert.match(auth.privateReply(DARREN, '482913').text, /PIN accepted/);
    c.add(50 * 60_000);
    assert.equal(await auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'c' }, cfg), DARREN, 'still unlocked at 50 minutes');
    c.add(50 * 60_000);
    assert.equal(await auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'd' }, cfg), DARREN, 'each use extends the unlock');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#434A: a late or mistyped PIN is handled by code and removed, never passed to Alfred', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock(), calls = [];
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    const auth = createOwnerAuth({ pins, fetchImpl: fakeBot(calls), now: c.now, waitMs: 0 });
    noteSource(auth);
    await assert.rejects(auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'p' }, cfg), /OWNER_PIN_REQUIRED/);
    // 5 digits while the PIN is awaited: a mistyped PIN, removed, not counted as a failure.
    assert.match(auth.privateReply(DARREN, '54285').text, /isn’t a 6 digit PIN/);
    // 20 minutes later the 10-minute window has closed: the digits are still a PIN attempt.
    c.add(20 * 60_000);
    assert.match(auth.privateReply(DARREN, '54285').text, /isn’t a 6 digit PIN.*deleted/);
    assert.match(auth.privateReply(DARREN, '111111').text, /did not match.*deleted/);
    assert.match(auth.privateReply(DARREN, '482913').text, /PIN accepted.*timed out/);
    assert.equal(auth.grantFor(GROUP, [DARREN]), DARREN, 'a late correct PIN still unlocks');
    assert.equal(auth.privateReply(DARREN, 'Still running ?'), null, 'normal text still goes to Alfred');
    // Long after any prompt, a number is just a number.
    c.add(3 * 60 * 60_000);
    assert.equal(auth.privateReply(DARREN, '542854'), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#434A: the reply_dispatch hook rewrites a late PIN message instead of handing it to the model', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock(), calls = [];
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    const auth = createOwnerAuth({ pins, fetchImpl: fakeBot(calls), now: c.now, waitMs: 0 });
    noteSource(auth);
    await assert.rejects(auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'p' }, cfg), /OWNER_PIN_REQUIRED/);
    c.add(20 * 60_000);
    let hook; const api = { config: cfg, on: (name, fn) => { if (name === 'reply_dispatch') hook = fn; } };
    const edits = [];
    registerOwnerCode(api, { auth, fetchImpl: fakeBot(calls), editOwnPinMessage: async (o, h, t) => { edits.push(t); return true; } });
    const n = { SenderId: DARREN, InboundAccessAuthorized: true, AccountId: 'default', OriginatingChannel: 'telegram', SessionKey: `agent:main:telegram:direct:${DARREN}`, BodyForCommands: '542854', MessageSid: '1086269' };
    const out = await hook({ ctx: n }, { dispatcher: { sendFinalReply: () => true }, recordProcessed() {}, markIdle() {} });
    assert.equal(out?.handled, true, 'code handled it; no model turn');
    assert.equal(edits.length, 1); assert.doesNotMatch(edits[0], /542854/); assert.match(edits[0], /did not match/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#445A: a PIN entered after the wait ran out continues the timed-out request by itself', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock(), calls = [];
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    const auth = createOwnerAuth({ pins, fetchImpl: fakeBot(calls), now: c.now, waitMs: 180_000, sleep: async ms => c.add(ms) });
    noteSource(auth, { chatId: DARREN, messageId: '1086319', chatName: 'Private chat with Alfred', text: 'So find the link' });
    // The PIN digits themselves are never remembered as the owner's request.
    assert.equal(auth.noteInbound({ chatId: DARREN, senderId: DARREN, text: '482913', messageId: '1086320', chatName: 'Private chat with Alfred' }), false);
    await assert.rejects(auth.require({ chatId: DARREN, owners: [DARREN], purpose: 'p', targetGroupTitle: 'your private chat' }, cfg), /OWNER_PIN_TIMEOUT/);
    // Inside the 10-minute PIN window but after the 3-minute wait.
    c.add(2 * 60_000);
    const r = auth.privateReply(DARREN, '482913');
    assert.match(r.text, /continuing your request now/);
    assert.deepEqual(r.resume.map(x => [x.chatId, x.text]), [[DARREN, 'So find the link']]);
    assert.equal(auth.privateReply(DARREN, '482913')?.resume, undefined, 'resumed once only');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#445A: late PIN after the window closed resumes through the hook, and the PIN never reaches the request text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock(), calls = [];
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    const auth = createOwnerAuth({ pins, fetchImpl: fakeBot(calls), now: c.now, waitMs: 180_000, sleep: async ms => c.add(ms) });
    noteSource(auth, { text: 'Find the notice link' });
    await assert.rejects(auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'p' }, cfg), /OWNER_PIN_TIMEOUT/);
    c.add(20 * 60_000);
    let hook; const api = { config: cfg, on: (name, fn) => { if (name === 'reply_dispatch') hook = fn; } };
    const resumed = [];
    registerOwnerCode(api, { auth, fetchImpl: fakeBot(calls), editOwnPinMessage: async () => true, resumeRequest: async r => { resumed.push(r); return true; } });
    const n = { SenderId: DARREN, InboundAccessAuthorized: true, AccountId: 'default', OriginatingChannel: 'telegram', SessionKey: `agent:main:telegram:direct:${DARREN}`, BodyForCommands: '482913', MessageSid: '1086322' };
    const out = await hook({ ctx: n }, { dispatcher: { sendFinalReply: () => true }, recordProcessed() {}, markIdle() {} });
    assert.equal(out.handled, true);
    await new Promise(r => setTimeout(r, 10));
    assert.equal(resumed.length, 1); assert.equal(resumed[0].chatId, GROUP); assert.equal(resumed[0].text, 'Find the notice link');
    const { resumeText, resumeSessionKey } = await import('./owner-code.mjs');
    assert.doesNotMatch(resumeText(resumed[0], DARREN), /482913/); assert.match(resumeText(resumed[0], DARREN), /Find the notice link/);
    assert.equal(resumeSessionKey({ chatId: GROUP, threadId: 7 }), `agent:main:telegram:group:${GROUP}:topic:7`);
    assert.equal(resumeSessionKey({ chatId: DARREN }), `agent:main:telegram:direct:${DARREN}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#445A: if the request cannot be restarted, Alfred says so instead of claiming it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock(), calls = [];
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    const auth = createOwnerAuth({ pins, fetchImpl: fakeBot(calls), now: c.now, waitMs: 180_000, sleep: async ms => c.add(ms) });
    noteSource(auth);
    await assert.rejects(auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'p' }, cfg), /OWNER_PIN_TIMEOUT/);
    let hook; const api = { config: cfg, on: (name, fn) => { if (name === 'reply_dispatch') hook = fn; } };
    registerOwnerCode(api, { auth, fetchImpl: fakeBot(calls), editOwnPinMessage: async () => true, resumeRequest: async () => false });
    const n = { SenderId: DARREN, InboundAccessAuthorized: true, AccountId: 'default', OriginatingChannel: 'telegram', SessionKey: `agent:main:telegram:direct:${DARREN}`, BodyForCommands: '482913', MessageSid: '5' };
    await hook({ ctx: n }, { dispatcher: { sendFinalReply: () => true }, recordProcessed() {}, markIdle() {} });
    await new Promise(r => setTimeout(r, 10));
    assert.equal(calls.some(x => x.method === 'sendMessage' && /couldn’t restart your earlier request/.test(x.params.text)), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
