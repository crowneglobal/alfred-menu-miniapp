import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createOwnerAuth, createPinStore, registerOwnerCode } from './owner-code.mjs';
import { createPinMiniAppHandler, validateTelegramInitData } from './pin-miniapp.mjs';
// #498A: tests never read the real guard config (it turns on the in-chat PIN Mini App).
process.env.SAFETY_GUARD_CONFIG ??= '/nonexistent/safety-guard-config.json';

const TOKEN = '1675873115:test-token', DARREN = '1078092674', FIO = '6623841750';
const GROUP = '-1003977652388', TOPIC = 628, MESSAGE = '122', PIN = '482913';
const cfg = { channels: { telegram: { botToken: TOKEN } } };
const clock = () => { let value = 2_000_000_000_000; return { now: () => value, add: ms => { value += ms; } }; };
const fakeBot = calls => async (url, init) => {
  const method = url.split('/').pop(), params = JSON.parse(init.body); calls.push({ method, params });
  return { json: async () => ({ ok: true, result: method === 'getChat' ? { title: 'History Requests' } : { message_id: calls.length } }) };
};
const signed = (userId, now, extra = {}) => {
  const fields = { auth_date: String(Math.floor(now() / 1000)), query_id: 'AAE-test', user: JSON.stringify({ id: Number(userId), first_name: 'Owner' }), ...extra };
  const check = Object.entries(fields).sort(([a],[b]) => a.localeCompare(b)).map(([k,v]) => `${k}=${v}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(TOKEN).digest();
  fields.hash = createHmac('sha256', secret).update(check).digest('hex');
  return new URLSearchParams(fields).toString();
};
const launchData = (userId, id, now) => signed(userId, now, { start_param: `pin_${id}` });
const invoke = async (handler, { path = '/api/pin/submit', method = 'POST', initData = '', body } = {}) => {
  const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)]); req.method = method; req.url = path;
  req.headers = { 'content-type': 'application/json', 'x-telegram-init-data': initData };
  const headers = {}; let text = '';
  const res = { statusCode: 0, setHeader: (k,v) => { headers[k] = v; }, end: value => { text = String(value ?? ''); } };
  await handler(req, res); return { status: res.statusCode, headers, body: headers['content-type']?.startsWith('application/json') && text ? JSON.parse(text) : text };
};
const fixture = ({ waitMs = 5_000 } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-app-')), c = clock(), calls = [], sleepers = [];
  const pins = createPinStore({ path: join(dir, 'pins.json'), now: c.now }); pins.set(DARREN, PIN);
  const auth = createOwnerAuth({ pins, fetchImpl: fakeBot(calls), now: c.now, waitMs, sleep: async () => new Promise(resolve => sleepers.push(resolve)) });
  auth.noteInbound({ chatId: GROUP, threadId: TOPIC, senderId: DARREN, senderName: 'DRO', text: 'Find the exact old comment', messageId: MESSAGE, chatName: 'History Requests', topicName: 'Originals' });
  return { dir, c, calls, sleepers, pins, auth, done: () => rmSync(dir, { recursive: true, force: true }) };
};
const waitUntil = async predicate => { for (let i=0;i<20;i++){ if(predicate()) return; await new Promise(resolve => setImmediate(resolve)); } throw Error('condition not reached'); };
const challengeFrom = calls => {
  const group = calls.find(x => x.method === 'sendMessage' && x.params.chat_id === GROUP)?.params;
  const url = group?.reply_markup?.inline_keyboard?.[0]?.[0]?.url;
  const value = new URL(url).searchParams.get('start');
  return { group, id: value?.replace(/^pin_/, '') };
};

test('group uses a bound private deep link in the source chat, never the banking Main Mini App', async () => {
  const t = fixture();
  try {
    const pending = t.auth.require({ chatId: GROUP, threadId: TOPIC, owners: [DARREN], purpose: 'read original history' }, cfg);
    await waitUntil(() => t.calls.some(x => x.params.chat_id === GROUP));
    const { group, id } = challengeFrom(t.calls);
    assert.match(id, /^[A-Za-z0-9_-]{32}$/); assert.equal(group.message_thread_id, TOPIC);
    assert.deepEqual(group.reply_parameters, { message_id: Number(MESSAGE) });
    assert.match(group.reply_markup.inline_keyboard[0][0].url, /^https:\/\/t\.me\/Alfred4bot\?start=pin_[A-Za-z0-9_-]{32}$/);
    assert.equal(group.reply_markup.inline_keyboard[0][0].text, 'Submit Pin · 12h 0m 0s');
    assert.equal(group.text, '<a href="tg://user?id=1078092674">@dro238</a> Alfred needs to view message history above.');
    assert.equal('web_app' in group.reply_markup.inline_keyboard[0][0], false);
    assert.doesNotMatch(group.reply_markup.inline_keyboard[0][0].url, /\/app\?startapp=/, 'the banking Main Mini App route is not used');
    assert.doesNotMatch(JSON.stringify(t.calls), new RegExp(PIN));
    assert.equal(t.auth.submitChallenge(id, DARREN, PIN).ok,true); await waitUntil(()=>t.sleepers.length>0);t.sleepers.shift()();
    assert.equal(await pending, DARREN);
  } finally { t.done(); }
});

test('private /start is handled outside the AI and returns the secure PIN web app', async () => {
  const t = fixture({ waitMs: 0 });
  try {
    await assert.rejects(t.auth.require({ chatId: GROUP, threadId: TOPIC, owners: [DARREN], purpose: 'p' }, cfg), /OWNER_PIN_REQUIRED/);
    const { id } = challengeFrom(t.calls); let hook;
    registerOwnerCode({ config: cfg, on: (name, fn) => { if(name === 'reply_dispatch') hook = fn; }, registerCommand() {} }, { auth: t.auth, fetchImpl: fakeBot(t.calls) });
    const ctx = { recordProcessed() {}, markIdle() {}, dispatcher: { sendFinalReply() { throw Error('AI reply must not run'); } } };
    const out = await hook({ ctx: { SenderId:DARREN, InboundAccessAuthorized:true, AccountId:'default', OriginatingChannel:'telegram', SessionKey:`agent:main:telegram:direct:${DARREN}`, BodyForCommands:`/start pin_${id}` } }, ctx);
    assert.equal(out.handled, true);
    const message = t.calls.at(-1).params;
    assert.equal(message.chat_id, DARREN);
    assert.equal(message.reply_markup.inline_keyboard[0][0].web_app.url, `https://alfred.ai/api/pin/app?c=${id}`);
    assert.doesNotMatch(JSON.stringify(message), new RegExp(PIN));
  } finally { t.done(); }
});

test('signed identity, wrong PIN, replay, and exact once-only continuation are enforced', async () => {
  const t = fixture();
  try {
    const pending = t.auth.require({ chatId: GROUP, threadId: TOPIC, owners: [DARREN], purpose: 'p' }, cfg);
    await waitUntil(() => t.calls.some(x => x.params.chat_id === GROUP));
    const { id } = challengeFrom(t.calls), resumes = [];
    const handler = createPinMiniAppHandler({ auth:t.auth, token:()=>TOKEN, now:t.c.now, resumeRequest: async item => { resumes.push(item); return true; } });
    assert.equal((await invoke(handler,{initData:signed(FIO,t.c.now),body:{challenge:id,pin:PIN}})).status,403,'wrong signed identity');
    assert.equal((await invoke(handler,{initData:signed(DARREN,t.c.now),body:{challenge:id,pin:'111111'}})).status,401,'wrong PIN');
    assert.equal((await invoke(handler,{initData:signed(DARREN,t.c.now),body:{challenge:id,pin:PIN}})).status,200);
    assert.equal((await invoke(handler,{initData:signed(DARREN,t.c.now),body:{challenge:id,pin:PIN}})).status,409,'replay');
    assert.equal(resumes.length,0,'live waiter, not a duplicate enqueue');
    t.sleepers.splice(0).forEach(resolve => resolve()); assert.equal(await pending,DARREN);
  } finally { t.done(); }
});

test('expired challenge and expired or forged Telegram initData are rejected', async () => {
  const t = fixture({ waitMs: 0 });
  try {
    await assert.rejects(t.auth.require({ chatId:GROUP,threadId:TOPIC,owners:[DARREN],purpose:'p' },cfg),/OWNER_PIN_REQUIRED/);
    const { id } = challengeFrom(t.calls), handler=createPinMiniAppHandler({auth:t.auth,token:()=>TOKEN,now:t.c.now});
    const old=launchData(DARREN,id,t.c.now); t.c.add(12*60*60_000);
    assert.equal((await invoke(handler,{initData:launchData(DARREN,id,t.c.now),body:{challenge:id,pin:PIN}})).status,410);
    assert.equal((await invoke(handler,{initData:old,body:{challenge:id,pin:PIN}})).status,401);
    const forged=new URLSearchParams(launchData(DARREN,id,t.c.now));forged.set('user',JSON.stringify({id:Number(FIO)}));
    assert.throws(()=>validateTelegramInitData(forged.toString(),TOKEN,{now:t.c.now}),/invalid/);
  } finally { t.done(); }
});

test('challenge whose synchronous wait ended resumes only its bound request once and does not retain the secret', async () => {
  const t = fixture({ waitMs: 2_000 });
  try {
    const pending=t.auth.require({chatId:GROUP,threadId:TOPIC,owners:[DARREN],purpose:'p'},cfg);
    const timedOut=assert.rejects(pending,/OWNER_PIN_WAITING/);
    for(let i=0;i<2;i++){await waitUntil(()=>t.sleepers.length>0);t.c.add(1_000);t.sleepers.shift()();await new Promise(resolve=>setImmediate(resolve));}
    await timedOut; const {id}=challengeFrom(t.calls),resumes=[];
    const handler=createPinMiniAppHandler({auth:t.auth,token:()=>TOKEN,now:t.c.now,resumeRequest:async item=>{resumes.push(item);return true;}});
    const request={challenge:id,pin:PIN};assert.equal((await invoke(handler,{initData:launchData(DARREN,id,t.c.now),body:request})).status,200);
    assert.equal(request.pin,PIN,'caller object is not mutated or persisted by the HTTP parser');
    assert.deepEqual(resumes.map(x=>[x.chatId,x.threadId,x.text]),[[GROUP,TOPIC,'Find the exact old comment']]);
    assert.equal((await invoke(handler,{initData:launchData(DARREN,id,t.c.now),body:{challenge:id,pin:PIN}})).status,409);
    assert.equal(resumes.length,1);
  } finally { t.done(); }
});

test('resume failure edits the same canonical message to retryable Resend state', async()=>{
  const t=fixture({waitMs:2_000});
  try{
    const pending=t.auth.require({chatId:GROUP,threadId:TOPIC,owners:[DARREN],purpose:'p'},cfg);
    const waiting=assert.rejects(pending,/OWNER_PIN_WAITING/);
    for(let i=0;i<2;i++){await waitUntil(()=>t.sleepers.length>0);t.c.add(1_000);t.sleepers.shift()();await new Promise(resolve=>setImmediate(resolve));}
    await waiting;const{id}=challengeFrom(t.calls);
    const handler=createPinMiniAppHandler({auth:t.auth,token:()=>TOKEN,now:t.c.now,resumeRequest:async()=>false});
    const response=await invoke(handler,{initData:launchData(DARREN,id,t.c.now),body:{challenge:id,pin:PIN}});
    assert.equal(response.status,503);assert.match(response.body.message,/Tap Resend/);
    const edit=t.calls.findLast(x=>x.method==='editMessageText');
    assert.equal(edit.params.message_id,1);assert.match(edit.params.text,/Request failed/);
    assert.equal(edit.params.reply_markup.inline_keyboard[0][0].text,'Resend');
  }finally{t.done();}
});

test('mini app is masked, no-store, and never embeds a PIN', async () => {
  const handler=createPinMiniAppHandler({auth:{}}),response=await invoke(handler,{path:'/api/pin/app',method:'GET'});
  assert.equal(response.status,200); assert.equal(response.headers['cache-control'],'private, no-store, max-age=0');
  assert.match(response.body,/type="password"/); assert.match(response.body,/inputmode="numeric"/);
  // #498A: ?c= (private web_app button) or a pin_-prefixed start_param (direct link over the group chat).
  assert.match(response.body,/q\.get\('c'\)/); assert.match(response.body,/\^pin_\[A-Za-z0-9_-\]\{32\}\$/);
  assert.match(response.body,/Returning to the original chat/);
  assert.match(response.body,/never posted as a chat message/); assert.doesNotMatch(response.body,new RegExp(PIN));
});

// #498A: opened by a direct Mini App link inside the group, the form reads its challenge from start_param.
test('mini app accepts the challenge from the direct-link start_param as well as ?c=', async () => {
  const { APP_HTML } = await import('./pin-miniapp.mjs');
  assert.match(APP_HTML, /initDataUnsafe\.start_param/);
  assert.match(APP_HTML, /tgWebAppStartParam/);
  assert.match(APP_HTML, /get\('c'\)/);
});

// #498A: with the PIN Mini App configured, the group button opens the form over the group itself.
test('configured PIN Mini App puts the group button on a direct in-chat link', async () => {
  const { writeFileSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'pin-cfg-')), prev = process.env.SAFETY_GUARD_CONFIG;
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ pinMiniAppShortName: 'pin' }));
  process.env.SAFETY_GUARD_CONFIG = join(dir, 'config.json');
  const t = fixture();
  try {
    t.auth.require({ chatId: GROUP, threadId: TOPIC, owners: [DARREN], purpose: 'read original history' }, cfg).catch(() => {});
    await waitUntil(() => t.calls.some(x => x.params.chat_id === GROUP));
    const group = t.calls.find(x => x.params.chat_id === GROUP).params;
    assert.match(group.reply_markup.inline_keyboard[0][0].url, /^https:\/\/t\.me\/Alfred4bot\/pin\?startapp=pin_[A-Za-z0-9_-]{32}&mode=compact$/);
    assert.equal(t.calls.some(x => x.params.chat_id === DARREN), false, 'nothing is sent to the DM');
  } finally { process.env.SAFETY_GUARD_CONFIG = prev; t.done(); rmSync(dir, { recursive: true, force: true }); }
});
