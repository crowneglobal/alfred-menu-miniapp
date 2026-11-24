import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPinStore, createOwnerAuth, makePinCommands, requireOwnerCode, effectiveRequester, makeRetryHandler, registerOwnerCode, ANONYMOUS_ADMIN_ID } from './owner-code.mjs';
import { makeAccountHistoryFactory } from './account-history-tool.mjs';
import { makeLinkReadFactory } from './link-read-tool.mjs';
import { makeSourceHistoryFactory } from './source-history-tool.mjs';
// #498A: tests never read the real guard config (it turns on the in-chat PIN Mini App).
process.env.SAFETY_GUARD_CONFIG ??= '/nonexistent/safety-guard-config.json';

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
const DIRECT_PIN_RE = /^https:\/\/t\.me\/Alfred4bot\?start=pin_[A-Za-z0-9_-]{32}$/;
const challengeFromUrl = url => new URL(url).searchParams.get('start').replace(/^pin_/, '');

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

test('search everything launches the private PIN mini app from the group, then runs once per grant window', async () => {
  const t = setup(), runs = [];
  try {
    t.pins.set(DARREN, '482913');
    const tool = makeAccountHistoryFactory({ run: fakeRun(runs), loadNative, codes: t.auth, codeDeps: { fetchImpl: fakeBot(t.calls) } }).create(ctxFor(DARREN));
    await assert.rejects(tool.execute('1', { action: 'search', query: 'peterbilt' }), /OWNER_PIN_REQUIRED/);
    assert.equal(runs.length, 0);
    const prompt = t.calls.find(c => c.method === 'sendMessage').params;
    assert.equal(prompt.chat_id, GROUP); assert.doesNotMatch(JSON.stringify(prompt), /482913/, 'the prompt carries no secret');
    assert.equal(prompt.reply_parameters.message_id, 122);
    assert.match(prompt.reply_markup.inline_keyboard[0][0].url, DIRECT_PIN_RE);
    assert.equal('web_app' in prompt.reply_markup.inline_keyboard[0][0], false, 'groups use Telegram URL deep links');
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

test('a named owner reads all authors of the current group without any PIN prompt (DRO 2026-11-12)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock(), calls = [];
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    const auth = createOwnerAuth({ pins, fetchImpl: fakeBot(calls), now: c.now, waitMs: 0 });
    noteSource(auth, { senderName: 'DRO', text: 'Alfred find my arrows emojis i posted a while back for asim here',
      messageId: '85', chatName: 'Alfred DM Bot & Live History Requests' });
    const nativeLoader = async () => ({ inspectAccount: () => ({ enabled: true, configured: true, accountId: 'default', token: '1675873115:fake', config: {} }),
      requesterAllowed: async () => true });
    const tool = makeSourceHistoryFactory({ nativeLoader, codes: auth, createReader: async () => { throw Error('READER_REACHED'); } }).create(ctxFor(DARREN));
    let failure = ''; try { await tool.execute('85', { action: 'search', query: 'arrows emojis' }); } catch (error) { failure = String(error.message ?? error); }
    assert.doesNotMatch(failure, /OWNER_PIN/);
    assert.equal(calls.filter(x => x.method === 'sendMessage').length, 0);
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
    assert.equal(prompt.message_thread_id,628);assert.equal(prompt.reply_parameters.message_id,122);
    assert.match(prompt.reply_markup.inline_keyboard[0][0].url,DIRECT_PIN_RE);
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
    const setupMessages=t.calls.filter(x=>x.method==='sendMessage');
    assert.equal(setupMessages.length,2,'setup sends one private instruction and one canonical group notice');
    const groupNotice=setupMessages.find(x=>String(x.params.chat_id)===GROUP);
    assert.match(groupNotice.params.text,/set a PIN privately/);
    assert.equal('reply_markup' in groupNotice.params,false,'Telegram never receives an empty inline keyboard');
    t.pins.set(DARREN, '482913');
    const bound = { chatId: GROUP, senderId: ANONYMOUS_ADMIN_ID };
    await assert.rejects(effectiveRequester(bound, cfg, t.auth, { fetchImpl: fakeBot([]) }), /OWNER_PIN_REQUIRED/);
    await t.pin.handler(dm(DARREN, '482913'));
    assert.equal(await effectiveRequester(bound, cfg, t.auth, { fetchImpl: fakeBot([]) }), DARREN);
    await assert.rejects(requireOwnerCode({ requester: ANONYMOUS_ADMIN_ID, chatId: '-100999', purpose: 'p' }, cfg, t.auth, { fetchImpl: fakeBot([], ['555']), roleOf: async () => 'member' }), /OWNER_PIN_UNAVAILABLE/);
  } finally { t.done(); }
});

test('a rejected canonical setup notice is repaired by the next exact request without weakening the PIN gate', async () => {
  const dir=mkdtempSync(join(tmpdir(),'pin-')),c=clock(),calls=[];
  try {
    const pins=createPinStore({path:join(dir,'pins.json'),now:c.now});
    let rejectGroup=true;
    const fetchImpl=async(url,init)=>{
      const method=url.split('?')[0].split('/').pop(),params=init?.body?JSON.parse(init.body):{};calls.push({method,params});
      if(method==='sendMessage'&&String(params.chat_id)===GROUP&&rejectGroup){rejectGroup=false;return{json:async()=>({ok:false})};}
      const result=method==='getChat'?{type:'supergroup',title:'History Requests'}:{message_id:91};
      return{json:async()=>({ok:true,result})};
    };
    const auth=createOwnerAuth({pins,fetchImpl,now:c.now,waitMs:0});noteSource(auth);
    await assert.rejects(auth.require({chatId:GROUP,owners:[DARREN],purpose:'repair-me'},cfg),/OWNER_PIN_DELIVERY_FAILED/);
    await assert.rejects(auth.require({chatId:GROUP,owners:[DARREN],purpose:'repair-me'},cfg),/OWNER_PIN_NOT_SET/);
    const groupAttempts=calls.filter(x=>x.method==='sendMessage'&&String(x.params.chat_id)===GROUP);
    assert.equal(groupAttempts.length,2,'the missing canonical notice is retried once for the exact request');
    assert.match(groupAttempts[1].params.text,/set a PIN privately/);
    assert.equal('reply_markup' in groupAttempts[1].params,false);
    assert.equal(auth.grantFor(GROUP,[DARREN]),null,'repair does not grant history access');
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('links: an owner link with no readable date needs the PIN, registered users read as themselves without one', async () => {
  const t = setup(), runs = [];
  try {
    t.pins.set(DARREN, '482913');
    const member = async (url, init) => url.includes('getChat?') ? { json: async () => ({ ok: true, result: { type: 'supergroup', title: 'Linked History Group' } }) } : fakeBot(t.calls)(url, init);
    const run = async p => { runs.push(p); return { messages: [{ messageId: 5, chatId: '-1001754361256', senderId:p.scope.senderId, body: 'x' }] }; };
    const owner = makeLinkReadFactory({ fetchImpl: member, codes: t.auth, run }).create(ctxFor(DARREN));
    await assert.rejects(owner.execute('1', { url: 'https://t.me/c/1754361256/5' }), /OWNER_PIN_REQUIRED/);
    const linkPrompt = t.calls.find(c => c.method === 'sendMessage').params;
    assert.match(linkPrompt.reply_markup.inline_keyboard[0][0].url,DIRECT_PIN_RE);
    assert.doesNotMatch(JSON.stringify(linkPrompt),/482913/);
    const user = makeLinkReadFactory({ fetchImpl: member, codes: t.auth, run }).create(ctxFor('42'));
    await user.execute('1', { url: 'https://t.me/c/1754361256/5' });
    // DRO 2026-11-12: the owner's linked message is fetched first so its date can be checked (two-week rule); with no
    // readable date nothing is released and the PIN is asked, as asserted above.
    assert.equal(runs.length, 2); assert.equal(runs[0].scope.senderId, DARREN); assert.equal(runs[1].scope.senderId, '42');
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
      const prompt = calls.find(x => x.method === 'sendMessage' && x.params.chat_id === GROUP).params;
      const challenge = challengeFromUrl(prompt.reply_markup.inline_keyboard[0][0].url);
      payload = `x:${auth.openChallenge(challenge,DARREN).challenge.rejectId}`;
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
    const prompt = calls.find(x => x.method === 'sendMessage' && x.params.chat_id === GROUP).params;
    assert.match(prompt.reply_markup.inline_keyboard[0][0].url,DIRECT_PIN_RE);
    assert.equal(prompt.reply_markup.inline_keyboard[0][0].text,'Submit Pin · 12h 0m 0s');
    assert.match(prompt.text,/<a href="tg:\/\/user\?id=1078092674">@dro238<\/a> needs to review message history in/);
    assert.match(prompt.text,/Tap Submit Pin to open the secure form here\./);
    assert.doesNotMatch(prompt.text,/type your .*pin/i);
    assert.equal(auth.grantFor(GROUP, [DARREN]), null, 'reject never grants access');
    assert.equal(calls.some(x => x.method === 'editMessageText' && /Rejected\. Nothing was read/.test(x.params.text)), true);
    const stale = await handler({ callback: { payload }, senderId: DARREN, callbackMessage: { chatId: DARREN },
      respond: { reply: async p => replies.push(p), editMessage: async p => edits.push(p) } });
    assert.deepEqual(stale, { handled: true }); assert.match(replies.at(-1).text, /no longer waiting/);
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
    const prompt = calls.find(x => x.method === 'sendMessage' && x.params.chat_id === GROUP).params;
    const challenge=challengeFromUrl(prompt.reply_markup.inline_keyboard[0][0].url);
    const rejectId=auth.openChallenge(challenge,DARREN).challenge.rejectId;
    assert.deepEqual(auth.rejectTap({ id: rejectId, senderId: DARREN, chatId: DARREN }), { ok: true });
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

test('one canonical message merges its twelve-hour countdown into Submit Pin, drops seconds after one minute, expires in place, and Resend is bound and idempotent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock(), calls = [], timers = [];
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    const schedule=(fn,ms)=>{timers.push({fn,ms});};
    const auth = createOwnerAuth({ pins, fetchImpl: fakeBot(calls), now: c.now, waitMs: 0, schedule });
    const handlers = {}, registered = [];
    registerOwnerCode({ on: (n, f) => handlers[n] = f, registerCommand() {}, registerInteractiveHandler: h => registered.push(h) }, { auth });
    handlers.message_received({ content: 'Alfred move all the history here over to Taller Medidor', senderId: DARREN, threadId: 7, messageId: '122', metadata: { channelName: 'History Requests', topicName: 'Taller Medidor' } }, { channelId: 'telegram', conversationId: `telegram:${GROUP}` });
    await assert.rejects(auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'p', threadId: 7 }, cfg), /OWNER_PIN_REQUIRED/);
    const notice = calls.find(x => x.method === 'sendMessage' && x.params.chat_id === GROUP).params;
    assert.equal(notice.message_thread_id, 7, 'waiting notice lands in the request topic');
    assert.equal(notice.reply_parameters.message_id,122,'launch is bound to the requesting message');
    assert.equal(calls.filter(x=>x.method==='sendMessage'&&x.params.chat_id===GROUP).length,1,'one canonical group message');
    assert.match(notice.reply_markup.inline_keyboard[0][0].url,DIRECT_PIN_RE);
    assert.equal(notice.reply_markup.inline_keyboard[0][0].text,'Submit Pin · 12h 0m 0s');
    assert.equal(notice.reply_markup.inline_keyboard[1][0].text,'Reject');
    assert.doesNotMatch(JSON.stringify(notice.reply_markup),/⏱|🕒|🕐/);
    assert.equal(notice.text,'<a href="tg://user?id=1078092674">@dro238</a> Alfred needs to view message history above.');
    c.add(1000); await timers.shift().fn();
    assert.equal(calls.at(-1).params.reply_markup.inline_keyboard[0][0].text,'Submit Pin · 11h 59m 59s');
    c.add(58_000); await timers.shift().fn();
    assert.equal(calls.at(-1).params.reply_markup.inline_keyboard[0][0].text,'Submit Pin · 11h 59m 1s','seconds remain at elapsed 59');
    c.add(1000); await timers.shift().fn();
    assert.equal(calls.at(-1).params.reply_markup.inline_keyboard[0][0].text,'Submit Pin · 11h 59m','seconds disappear at elapsed 60');
    c.add(1000); await timers.shift().fn();
    assert.equal(calls.at(-1).params.reply_markup.inline_keyboard[0][0].text,'Submit Pin · 11h 58m','seconds stay absent at elapsed 61');
    c.add(11*60*60_000+58*60_000+59_000); await timers.shift().fn();
    const edit=calls.at(-1).params, button=edit.reply_markup.inline_keyboard[0][0];
    assert.equal(edit.message_id,1); assert.match(edit.text,/PIN entry expired/);
    assert.equal(button.text,'Resend'); assert.match(button.callback_data,/^sgpin:r:[0-9a-f]{8}$/);
    assert.equal(registered[0].namespace, 'sgpin');
    const handler = makeRetryHandler({ auth }), payload = button.callback_data.slice('sgpin:'.length), edits = [];
    const tapCtx = (sender) => ({ callback: { payload }, senderId: sender, callbackMessage: { chatId: GROUP, messageId: 1 }, respond: { reply: async p => edits.push(p), editMessage: async p => edits.push(p) } });
    const stranger = await handler(tapCtx('42'));
    assert.equal(stranger.submitText, undefined); assert.match(edits.at(-1).text, /not for you/);
    const otherOwner = await handler(tapCtx('6623841750'));
    assert.equal(otherOwner.submitText, undefined, 'another owner cannot resend Darren’s bound request');
    const tap = await handler(tapCtx(DARREN));
    assert.deepEqual(tap, { handled: true, submitText: 'Alfred move all the history here over to Taller Medidor' }, 'the PIN message is never the resubmitted text');
    assert.match(calls.at(-1).params.text, /Resending this request/);
    await assert.rejects(auth.require({chatId:GROUP,owners:[DARREN],purpose:'p',threadId:7},cfg),/OWNER_PIN_REQUIRED/);
    assert.equal(calls.filter(x=>x.method==='sendMessage'&&x.params.chat_id===GROUP).length,1,'Resend reuses the canonical message');
    const again = await handler(tapCtx(DARREN));
    assert.equal(again.submitText, undefined); assert.match(edits.at(-1).text, /no longer active/);
    assert.deepEqual(await handler({ callback: { payload: 'z:1' } }), { handled: false });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('PIN challenge accepts at 11:59:59 and rejects at the 12:00:00 boundary without extending the grant window', async()=>{
  const make=()=>{const dir=mkdtempSync(join(tmpdir(),'pin-')),c=clock(),calls=[],pins=createPinStore({path:join(dir,'pins.json'),now:c.now});pins.set(DARREN,'482913');
    const auth=createOwnerAuth({pins,fetchImpl:fakeBot(calls),now:c.now,waitMs:0,schedule:()=>{}});noteSource(auth);return{dir,c,calls,auth};};
  const before=make(), boundary=make();
  try{
    await assert.rejects(before.auth.require({chatId:GROUP,owners:[DARREN],purpose:'p'},cfg),/OWNER_PIN_REQUIRED/);
    const challenge=challengeFromUrl(before.calls.find(x=>x.method==='sendMessage').params.reply_markup.inline_keyboard[0][0].url);
    before.c.add(12*60*60_000-1000);assert.equal(before.auth.submitChallenge(challenge,DARREN,'482913').ok,true);
    await assert.rejects(boundary.auth.require({chatId:GROUP,owners:[DARREN],purpose:'p'},cfg),/OWNER_PIN_REQUIRED/);
    const expired=challengeFromUrl(boundary.calls.find(x=>x.method==='sendMessage').params.reply_markup.inline_keyboard[0][0].url);
    boundary.c.add(12*60*60_000);assert.equal(boundary.auth.submitChallenge(expired,DARREN,'482913').reason,'expired');
    assert.equal(boundary.auth.grantFor(GROUP,[DARREN]),null);
  }finally{rmSync(before.dir,{recursive:true,force:true});rmSync(boundary.dir,{recursive:true,force:true});}
});

test('without a recorded source message, the PIN prompt falls back to the verified group title (t.me/c/2592331261/54)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock(), calls = [];
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    const auth = createOwnerAuth({ pins, fetchImpl: fakeBot(calls), now: c.now, waitMs: 0 });
    const warn = console.warn; console.warn = () => {};
    try { await assert.rejects(auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'search everything for "Google Photos"' }, cfg), /OWNER_PIN_REQUIRED|OWNER_PIN_TIMEOUT/); }
    finally { console.warn = warn; }
    assert.equal(calls.some(x => x.method === 'getChat'), true, 'group title verified with Telegram');
    assert.equal(calls.some(x => x.method === 'sendMessage'), true, 'the owner is still asked for the PIN');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('no PIN prompt when the group itself cannot be verified', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock(), calls = [];
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    const noChat = async (url, init) => url.endsWith('/getChat') ? { json: async () => ({ ok: false }) } : fakeBot(calls)(url, init);
    const auth = createOwnerAuth({ pins, fetchImpl: noChat, now: c.now, waitMs: 5_000, sleep: async ms => c.add(ms) });
    await assert.rejects(auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'p' }, cfg), /OWNER_PIN_PROVENANCE_UNAVAILABLE/);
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
    assert.deepEqual(sent, [GROUP], 'the launch button stays on the exact group request');
    assert.doesNotMatch(calls.find(x => x.params.chat_id === GROUP).params.text, /482913/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('11D: after the synchronous wait, the twelve-hour PIN request remains open in its canonical message', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock();
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    const auth = createOwnerAuth({ pins, fetchImpl: fakeBot([]), now: c.now, waitMs: 5_000, sleep: async ms => c.add(ms) });
    noteSource(auth);
    await assert.rejects(auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'p' }, cfg), /OWNER_PIN_WAITING/);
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
    assert.equal(calls.filter(x => x.method === 'sendMessage').length, 1, 'one prompt within 3 minutes');
    assert.equal(calls.find(x => x.method === 'sendMessage').params.chat_id,GROUP);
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
    // Twenty minutes later the twelve-hour entry window is still open.
    c.add(20 * 60_000);
    assert.match(auth.privateReply(DARREN, '54285').text, /isn’t a 6 digit PIN.*deleted/);
    assert.match(auth.privateReply(DARREN, '111111').text, /did not match/);
    assert.match(auth.privateReply(DARREN, '482913').text, /PIN accepted.*continuing/);
    assert.equal(auth.grantFor(GROUP, [DARREN]), DARREN, 'a correct PIN inside twelve hours unlocks');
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
    await assert.rejects(auth.require({ chatId: DARREN, owners: [DARREN], purpose: 'p', targetGroupTitle: 'your private chat' }, cfg), /OWNER_PIN_WAITING/);
    // Inside the twelve-hour PIN window but after the synchronous wait.
    c.add(2 * 60_000);
    const r = auth.privateReply(DARREN, '482913');
    assert.match(r.text, /continuing your request now/);
    assert.deepEqual(r.resume.map(x => [x.chatId, x.text]), [[DARREN, 'So find the link']]);
    assert.equal(auth.privateReply(DARREN, '482913')?.resume, undefined, 'resumed once only');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#445A: PIN inside the twelve-hour window resumes through the hook, and the PIN never reaches the request text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-')), c = clock(), calls = [];
  try {
    const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now });
    pins.set(DARREN, '482913');
    const auth = createOwnerAuth({ pins, fetchImpl: fakeBot(calls), now: c.now, waitMs: 180_000, sleep: async ms => c.add(ms) });
    noteSource(auth, { text: 'Find the notice link' });
    await assert.rejects(auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'p' }, cfg), /OWNER_PIN_WAITING/);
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
    await assert.rejects(auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'p' }, cfg), /OWNER_PIN_WAITING/);
    let hook; const api = { config: cfg, on: (name, fn) => { if (name === 'reply_dispatch') hook = fn; } };
    registerOwnerCode(api, { auth, fetchImpl: fakeBot(calls), editOwnPinMessage: async () => true, resumeRequest: async () => false });
    const n = { SenderId: DARREN, InboundAccessAuthorized: true, AccountId: 'default', OriginatingChannel: 'telegram', SessionKey: `agent:main:telegram:direct:${DARREN}`, BodyForCommands: '482913', MessageSid: '5' };
    await hook({ ctx: n }, { dispatcher: { sendFinalReply: () => true }, recordProcessed() {}, markIdle() {} });
    await new Promise(r => setTimeout(r, 10));
    assert.equal(calls.some(x => x.method === 'sendMessage' && /couldn’t restart your earlier request/.test(x.params.text)), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// #498A: with a PIN Mini App short name configured, the group button opens the form over the same chat.
test('PIN launch link stays in the source chat when a PIN Mini App is configured', async () => {
  const { pinLaunchUrl, pinMiniAppShortName } = await import('./owner-code.mjs');
  const id = 'a'.repeat(32);
  assert.equal(pinLaunchUrl(id, 'pin'), `https://t.me/Alfred4bot/pin?startapp=pin_${id}&mode=compact`);
  assert.match(pinLaunchUrl(id, null), DIRECT_PIN_RE);
  const dir = mkdtempSync(join(tmpdir(), 'pin-app-'));
  const { writeFileSync } = await import('node:fs');
  writeFileSync(join(dir, 'c.json'), JSON.stringify({ pinMiniAppShortName: 'pin' }));
  writeFileSync(join(dir, 'bad.json'), JSON.stringify({ pinMiniAppShortName: 'x/../evil' }));
  assert.equal(pinMiniAppShortName(join(dir, 'c.json')), 'pin');
  assert.equal(pinMiniAppShortName(join(dir, 'bad.json')), null);
  assert.equal(pinMiniAppShortName(join(dir, 'missing.json')), null);
  rmSync(dir, { recursive: true, force: true });
});

test('PIN request returns before the dynamic-tool deadline and preserves secure resumption', async () => {
  const t = setup();
  try {
    t.pins.set(DARREN, '482913');
    const started = t.c.now();
    const auth = createOwnerAuth({ pins: t.pins, fetchImpl: fakeBot(t.calls), now: t.c.now, sleep: async ms => t.c.add(ms) });
    noteSource(auth);
    await assert.rejects(auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'saved login' }, cfg), /OWNER_PIN_WAITING/);
    assert.ok(t.c.now() - started < 90_000);
    assert.equal(t.calls.filter(c => c.method === 'sendMessage').length, 1);
    const resumed = auth.privateReply(DARREN, '482913');
    assert.equal(resumed.resume[0].chatId, GROUP);
    assert.equal(resumed.resume[0].text, 'Find the original website request');
  } finally { t.done(); }
});

test('rejected PIN prompt exposes the Telegram reason and can be retried without a false waiting claim', async () => {
  const t = setup();
  try {
    t.pins.set(DARREN, '482913');
    let reject = true;
    const normal = fakeBot(t.calls);
    const fetchImpl = async (url, init) => url.endsWith('/sendMessage') && reject
      ? { json: async () => ({ ok: false, description: 'Bad Request: message thread not found' }) }
      : normal(url, init);
    const auth = createOwnerAuth({ pins: t.pins, fetchImpl, now: t.c.now, sleep: async ms => t.c.add(ms) });
    noteSource(auth);
    await assert.rejects(auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'saved login' }, cfg), /OWNER_PIN_DELIVERY_FAILED: TELEGRAM_PIN_API_REJECTED: sendMessage: Bad Request: message thread not found/);
    reject = false;
    await assert.rejects(auth.require({ chatId: GROUP, owners: [DARREN], purpose: 'saved login' }, cfg), /OWNER_PIN_WAITING/);
    assert.equal(t.calls.filter(c => c.method === 'sendMessage').length, 1);
  } finally { t.done(); }
});


test('disabled legacy Telegram accounts cannot issue a new PIN challenge from retained contexts',async()=>{
  let calls=0;const auth={require:async()=>{calls++;return DARREN;}};
  const request={requester:DARREN,chatId:GROUP,purpose:'scheduled old context'};
  for(const telegram of [{enabled:false},{enabled:true,accounts:{default:{enabled:false},myalfredai:{enabled:false},alfredlaw:{enabled:false}}}]){
    await assert.rejects(requireOwnerCode(request,{channels:{telegram}},auth),/legacy Telegram accounts are disabled/);
  }
  assert.equal(calls,0);
  assert.equal(await requireOwnerCode(request,{channels:{telegram:{accounts:{default:{enabled:true},alfredlaw:{enabled:false}}}}},auth),DARREN);
  assert.equal(calls,1,'an actually enabled legacy account preserves the original owner flow');
});
