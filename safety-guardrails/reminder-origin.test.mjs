import test from 'node:test'; import assert from 'node:assert/strict';
import { originFromSessionKey, parseTarget, targetMatchesOrigin, foreignChatRefs, makeCronGuard, makeOrphanHandler, makeMoveFlow, extractJobId, formatOrphanAlert } from './reminder-origin.mjs';

const GROUP = 'agent:main:telegram:group:-1002074550109:topic:1';
const TOPIC = 'agent:main:telegram:group:-1002122611379:topic:3776';
const fresh = () => ({ jobs: {}, orphans: {}, pendingMoves: {} });
const ctxFor = (sessionKey, extra = {}) => ({ sessionKey, toolCallId: 'tc1', requester: { channel: 'telegram', accountId: 'default', senderId: '111' }, ...extra });
const addJob = (delivery, message = 'Remind: pay rent') => ({ toolName: 'cron', params: { action: 'add', job: { name: 'r', schedule: { kind: 'every', everyMs: 1 }, sessionTarget: 'isolated', payload: { kind: 'agentTurn', message }, ...(delivery ? { delivery } : {}) } } });

test('parses origins and targets', () => {
  assert.deepEqual(originFromSessionKey(TOPIC), { channel: 'telegram', accountId: undefined, kind: 'group', chatId: '-1002122611379', threadId: 3776, sessionKey: TOPIC });
  assert.equal(originFromSessionKey('agent:alfredlaw:telegram:alfredlaw:direct:555').accountId, 'alfredlaw');
  assert.equal(originFromSessionKey('agent:main:main'), null);
  assert.deepEqual(parseTarget('telegram:-100123:topic:5'), { chatId: '-100123', threadId: 5 });
  assert.deepEqual(parseTarget('-100123', '9'), { chatId: '-100123', threadId: 9 });
});

test('add with no target is pinned to the origin topic, bestEffort off, creator recorded', () => {
  const state = fresh(); let saved = 0;
  const g = makeCronGuard({ state, save: () => saved++ });
  const r = g.before(addJob(), ctxFor(TOPIC));
  assert.deepEqual(r.params.job.delivery, { mode: 'announce', channel: 'telegram', to: '-1002122611379', threadId: 3776, bestEffort: false });
  g.after({ toolName: 'cron', result: { details: { id: 'job-1' } } }, ctxFor(TOPIC));
  assert.equal(state.jobs['job-1'].creatorId, '111'); assert.equal(state.jobs['job-1'].chatId, '-1002122611379'); assert.equal(saved, 1);
});

test('add targeting another group, another topic, or reading another chat is blocked', () => {
  const g = makeCronGuard({ state: fresh(), save() {} });
  assert.equal(g.before(addJob({ channel: 'telegram', to: '-1009999999999' }), ctxFor(GROUP)).block, true);
  assert.equal(g.before(addJob({ to: 'telegram:-1002122611379:topic:12' }), ctxFor(TOPIC)).block, true);
  const bali = addJob(undefined, 'You are a reminder agent for Telegram group -1003977652388. Check history...');
  assert.match(g.before(bali, ctxFor(GROUP)).blockReason, /-1003977652388/);
  // explicit same-chat target is fine; General topic == no topic
  assert.equal(g.before(addJob({ to: 'telegram:-1002074550109' }), ctxFor(GROUP)).block, undefined);
});

test('update can only retarget to the chat it is issued from', () => {
  const state = fresh(); state.jobs.j = { chatId: '-1002074550109', creatorId: '111' };
  const g = makeCronGuard({ state, save() {} });
  const upd = d => ({ toolName: 'cron', params: { action: 'update', jobId: 'j', job: { delivery: d } } });
  assert.equal(g.before(upd({ to: '-1005555555555' }), ctxFor(GROUP)).block, true);
  const ok = g.before(upd({ to: '-1002122611379', threadId: 3776 }), ctxFor(TOPIC));
  assert.equal(ok.params.job.delivery.to, '-1002122611379'); assert.equal(state.jobs.j.chatId, '-1002122611379');
  assert.equal(g.before(upd({ to: '-1005555555555' }), {}).block, true); // no conversation (CLI/cron run)
});

test('non-cron tools, list/remove and webhook delivery pass untouched', () => {
  const g = makeCronGuard({ state: fresh(), save() {} });
  assert.equal(g.before({ toolName: 'message', params: {} }, ctxFor(GROUP)), undefined);
  assert.equal(g.before({ toolName: 'cron', params: { action: 'remove', jobId: 'x' } }, ctxFor(GROUP)), undefined);
  assert.equal(g.before(addJob({ mode: 'webhook', to: 'https://x' }), ctxFor(GROUP)), undefined);
});

test('extracts job id from tool results', () => {
  assert.equal(extractJobId({ content: [{ type: 'text', text: JSON.stringify({ id: 'abc' }) }] }), 'abc');
  assert.equal(extractJobId({ details: { job: { id: 'def' } } }), 'def');
});

function fakeTelegram({ memberStatus = 'member', error, title, chatError, chatId = job.delivery.to } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const method = url.split('/').pop(); const body = JSON.parse(init.body); calls.push({ method, body });
    if (method === 'getChat') return { json: async () => chatError ? { ok: false, description: chatError } : { ok: true, result: { id: chatId, title } } };
    if (method === 'getMe') return { json: async () => ({ ok: true, result: { id: 42 } }) };
    if (method === 'getChatMember') return { json: async () => error ? { ok: false, ...error } : { ok: true, result: { status: memberStatus } } };
    if (method === 'sendMessage') return { json: async () => ({ ok: true, result: { message_id: 7 } }) };
  };
  return { calls, fetchImpl };
}
const cfg = { channels: { telegram: { accounts: { default: { botToken: '1:x' } } } } };
function fakeCron(jobs) {
  const updates = [], removed = [];
  return { updates, removed, list: async () => jobs, update: async (id, p) => updates.push([id, p]), remove: async id => removed.push(id) };
}
const job = { id: 'j1', name: 'Bali nudge', enabled: true, delivery: { mode: 'announce', channel: 'telegram', to: '-1003977652388' } };

test('sweep: bot kicked -> pause job and DM creator with Move/Cancel buttons (once)', async () => {
  const state = fresh(); state.jobs.j1 = { creatorId: '111' };
  const tg = fakeTelegram({ memberStatus: 'kicked' }); const cron = fakeCron([job]);
  const h = makeOrphanHandler({ state, save() {}, getCfg: () => cfg, getCron: () => cron, fetchImpl: tg.fetchImpl });
  await h.sweep(); await h.sweep();
  assert.deepEqual(cron.updates, [['j1', { enabled: false }]]);
  const sends = tg.calls.filter(c => c.method === 'sendMessage');
  assert.equal(sends.length, 1); assert.equal(sends[0].body.chat_id, '111');
  assert.deepEqual(sends[0].body.reply_markup.inline_keyboard.flat().map(b => b.callback_data), ['rmd:m:j1', 'rmd:c:j1']);
});

test('sweep: healthy group and network errors do nothing; 403 orphans', async () => {
  for (const [opts, expect] of [[{}, 0], [{ error: { error_code: 403, description: 'Forbidden: bot was kicked from the supergroup chat' } }, 1]]) {
    const state = fresh(); const tg = fakeTelegram(opts); const cron = fakeCron([job]);
    await makeOrphanHandler({ state, save() {}, getCfg: () => cfg, getCron: () => cron, fetchImpl: tg.fetchImpl }).sweep();
    assert.equal(cron.updates.length, expect);
  }
});

test('cron_changed delivery failure to a dead chat orphans; unrelated failures do not', async () => {
  const state = fresh(); const tg = fakeTelegram(); const cron = fakeCron([job]);
  const h = makeOrphanHandler({ state, save() {}, getCfg: () => cfg, getCron: () => cron, fetchImpl: tg.fetchImpl });
  await h.onCronChanged({ action: 'finished', jobId: 'j1', deliveryStatus: 'not-delivered', deliveryError: 'ETIMEDOUT' });
  assert.equal(cron.updates.length, 0);
  await h.onCronChanged({ action: 'finished', jobId: 'j1', deliveryStatus: 'not-delivered', deliveryError: '400: Bad Request: chat not found' });
  assert.equal(cron.updates.length, 1);
  assert.equal(tg.calls.find(c => c.method === 'sendMessage').body.chat_id, '1078092674'); // unknown creator -> fallback owner
});

test('Move button then /reminder_here in new topic re-enables there; Cancel removes', async () => {
  const state = fresh(); state.jobs.j1 = { creatorId: '111', chatId: job.delivery.to, title: 'Old Group' }; state.orphans.j1 = { notified: { to: '111' } };
  const cron = fakeCron([job]); let t = 1000;
  const flow = makeMoveFlow({ state, save() {}, getCron: () => cron, isOwner: () => false, now: () => t });
  const edits = [];
  const btn = (payload, senderId = '111') => ({ senderId, callback: { payload }, respond: { editMessage: async p => edits.push(p), reply: async p => edits.push(p) } });
  await flow.onButton(btn('m:j1', '999'));
  assert.match(edits.pop().text, /Only the person/);
  await flow.onButton(btn('m:j1'));
  const moving = edits.pop();
  assert.equal(moving.text, 'Search new group\n/reminder_search <group name>');
  assert.deepEqual(moving.buttons, []);
  const res = await flow.onCommand({ senderId: '111', sessionKey: TOPIC, accountId: 'default' });
  assert.match(res.text, /will post here/);
  assert.deepEqual(cron.updates[0], ['j1', { enabled: true, delivery: { mode: 'announce', channel: 'telegram', to: '-1002122611379', threadId: 3776, bestEffort: false, accountId: 'default' } }]);
  assert.equal(state.orphans.j1, undefined); assert.equal(state.jobs.j1.chatId, '-1002122611379');
  assert.equal(state.jobs.j1.title, undefined);
  assert.match((await flow.onCommand({ senderId: '111', sessionKey: TOPIC })).text, /No reminder/);
  await flow.onButton(btn('c:j1'));
  assert.deepEqual(cron.removed, ['j1']); assert.equal(state.jobs.j1, undefined);
});

test('formatter renders title/topic and plain buttons without changing callback ids', () => {
  const alert = formatOrphanAlert(job, 'Bali Owners', 27);
  assert.equal(alert.text, ['Reminder Failed', 'Bali nudge', '<a href="https://t.me/c/3977652388/27">Bali Owners</a>'].join(String.fromCharCode(10)));
  assert.equal(alert.parse_mode, 'HTML');
  assert.deepEqual(alert.link_preview_options, { is_disabled: true });
  assert.equal(alert.text.split(String.fromCharCode(10)).length, 3);
  assert.ok(!alert.text.includes(job.delivery.to));
  assert.deepEqual(alert.reply_markup.inline_keyboard, [
    [{ text: 'Move to another group', callback_data: 'rmd:m:j1' }],
    [{ text: 'Cancel reminder', callback_data: 'rmd:c:j1' }],
  ]);
  for (const title of [undefined, '', '  ', job.delivery.to]) {
    const unknown = formatOrphanAlert(job, title, 1).text;
    assert.ok(unknown.includes('Group name unavailable'));
    assert.ok(!unknown.includes(job.delivery.to));
    assert.ok(!unknown.includes('(topic 1)'));
  }
});

test('orphan uses live title, persists cache, keeps delivery and pause semantics', async () => {
  const state = fresh(); state.jobs.j1 = { creatorId: '111', chatId: job.delivery.to, title: 'Old title' };
  const tg = fakeTelegram({ title: 'Current Group Name' }); const cron = fakeCron([job]);
  const before = JSON.stringify(job);
  await makeOrphanHandler({ state, save() {}, getCfg: () => cfg, getCron: () => cron, fetchImpl: tg.fetchImpl }).orphan(job, 'chat not found');
  const send = tg.calls.find(c => c.method === 'sendMessage').body;
  assert.match(send.text, /Current Group Name/);
  assert.ok(!send.text.includes(job.delivery.to));
  assert.equal(state.jobs.j1.title, 'Current Group Name');
  assert.equal(state.orphans.j1.chatId, job.delivery.to);
  assert.deepEqual(cron.updates, [['j1', { enabled: false }]]);
  assert.deepEqual(cron.removed, []);
  assert.equal(JSON.stringify(job), before);
  assert.equal(send.chat_id, '111');
});

test('inaccessible metadata uses cache, rejects stale/wrong-id metadata, hides unknown ids', async () => {
  for (const [rec, opts, expected] of [
    [{ chatId: job.delivery.to, title: 'Cached Group' }, { chatError: 'chat not found' }, 'Cached Group'],
    [{ chatId: job.delivery.to, title: 'Cached Group' }, { title: 'Wrong Group', chatId: '-1009999999999' }, 'Cached Group'],
    [{ chatId: '-1009999999999', title: 'Stale Group' }, { chatError: 'Forbidden' }, 'Group name unavailable'],
    [{ title: job.delivery.to }, { chatError: 'Forbidden' }, 'Group name unavailable'],
    [{}, { chatError: 'Forbidden' }, 'Group name unavailable'],
  ]) {
    const state = fresh(); state.jobs.j1 = { creatorId: '111', ...rec };
    const tg = fakeTelegram(opts); const cron = fakeCron([job]);
    await makeOrphanHandler({ state, save() {}, getCfg: () => cfg, getCron: () => cron, fetchImpl: tg.fetchImpl }).orphan(job, 'chat not found');
    const text = tg.calls.find(c => c.method === 'sendMessage').body.text;
    assert.ok(text.includes('>' + expected + '</a>'));
    assert.ok(!text.includes(job.delivery.to));
    assert.ok(!text.includes('Wrong Group'));
    assert.ok(!text.includes('Stale Group'));
  }
});

test('healthy sweep caches title for later loss without changing routing or status', async () => {
  const state = fresh(); const tg = fakeTelegram({ title: 'Verified Group' }); const cron = fakeCron([job, { ...job, id: 'j2' }]);
  await makeOrphanHandler({ state, save() {}, getCfg: () => cfg, getCron: () => cron, fetchImpl: tg.fetchImpl }).sweep();
  assert.equal(state.jobs.j1.title, 'Verified Group');
  assert.equal(state.jobs.j2.title, 'Verified Group');
  assert.equal(state.jobs.j1.chatId, job.delivery.to);
  assert.deepEqual(cron.updates, []); assert.deepEqual(cron.removed, []);
  assert.ok(!tg.calls.some(c => c.method === 'sendMessage'));
  const unavailable = fakeTelegram({ chatError: 'chat not found' });
  await makeOrphanHandler({ state, save() {}, getCfg: () => cfg, getCron: () => cron, fetchImpl: unavailable.fetchImpl }).orphan(job, 'chat not found');
  assert.match(unavailable.calls.find(c => c.method === 'sendMessage').body.text, /Verified Group/);
});

test('retargeting clears a title from the previous group', () => {
  const state = fresh(); state.jobs.j1 = { chatId: job.delivery.to, title: 'Previous Group', creatorId: '111' };
  makeCronGuard({ state, save() {} }).before({ toolName: 'cron', params: { action: 'update', jobId: 'j1', job: { delivery: { to: '-1002122611379', threadId: 3776 } } } }, ctxFor(TOPIC));
  assert.equal(state.jobs.j1.title, undefined);
});

test('metadata network error retains verified title and notification controls', async () => {
  const state = fresh(); state.jobs.j1 = { creatorId: '111', chatId: job.delivery.to, title: 'Cached Group' };
  const tg = fakeTelegram(); const cron = fakeCron([job]);
  const fetchImpl = (url, init) => {
    if (url.endsWith('/getChat')) throw new Error('network unavailable');
    return tg.fetchImpl(url, init);
  };
  await makeOrphanHandler({ state, save() {}, getCfg: () => cfg, getCron: () => cron, fetchImpl }).orphan(job, 'chat not found');
  const send = tg.calls.find(c => c.method === 'sendMessage').body;
  assert.match(send.text, /Cached Group/);
  assert.deepEqual(send.reply_markup, formatOrphanAlert(job, 'Cached Group').reply_markup);
  assert.deepEqual(cron.updates, [['j1', { enabled: false }]]);
});


test('compact alert escapes names and links exact target without old prose', () => {
  const special = { ...job, name: 'A <B> & "C"\nD'.replace('\\n', String.fromCharCode(10)), delivery: { ...job.delivery, to: 'telegram:-1003482971452:topic:44' } };
  const alert = formatOrphanAlert(special, '<Owners> & "Team"');
  assert.equal(alert.text, ['Reminder Failed', 'A &lt;B&gt; &amp; &quot;C&quot; D', '<a href="https://t.me/c/3482971452/44">&lt;Owners&gt; &amp; &quot;Team&quot;</a>'].join(String.fromCharCode(10)));
  assert.equal(alert.text.split(String.fromCharCode(10)).length, 3);
  assert.ok(!/paused|removed|cancel it|Do you want|⚠/.test(alert.text));
  const general = formatOrphanAlert(job, 'Owners', 1);
  assert.ok(general.text.includes('href="https://t.me/c/3977652388"'));
  const invalid = formatOrphanAlert({ ...job, delivery: { to: 'bad" onclick="x' } }, 'Owners');
  assert.equal(invalid.text, ['Reminder Failed', 'Bali nudge', 'Owners'].join(String.fromCharCode(10)));
});

test('group search filters account, author access, duplicate groups and query', async () => {
  const { makeGroupSearch } = await import('./reminder-origin.mjs');
  const rows = [
    {sessionKey:'agent:main:telegram:group:-1001234567890',title:'Garden Group',accountId:'default'},
    {sessionKey:'agent:main:telegram:group:-1001234567890:topic:4',title:'Garden Group',accountId:'default'},
    {sessionKey:'agent:main:telegram:group:-1002345678901',title:'Garden Two',accountId:'other'},
    {sessionKey:'agent:main:telegram:direct:111',title:'Garden Private',accountId:'default'},
    {sessionKey:'agent:main:telegram:group:-1003456789012',title:'Unrelated',accountId:'default'},
  ];
  const state=fresh();const search=makeGroupSearch({state,getCfg:()=>({}),readGroups:()=>rows});
  assert.deepEqual(await search({query:'garden',senderId:'111',accountId:'default',isOwner:true}),[{chatId:'-1001234567890',title:'Garden Group'}]);
  assert.deepEqual(await search({query:'garden',senderId:'111',accountId:'default',isOwner:false}),[]);
  state.jobs.a={creatorId:'111',chatId:'-1001234567890',accountId:'default'};
  assert.equal((await search({query:'garden',senderId:'111',accountId:'default',isOwner:false})).length,1);
});

test('search and selection stay in requesting window and never reroute a job', async () => {
  const state=fresh();state.jobs.j1={creatorId:'111'};const cron=fakeCron([job]);const edits=[];
  const flow=makeMoveFlow({state,save(){},getCron:()=>cron,isOwner:()=>false,searchGroups:async()=>[{title:'Garden Group',chatId:'-1001234567890'}]});
  const button=payload=>({senderId:'111',accountId:'default',callback:{payload,chatId:'111'},respond:{editMessage:async x=>edits.push(x),reply:async x=>edits.push(x)}});
  await flow.onButton(button('m:j1'));
  assert.equal(edits[0].text,'Search new group\n/reminder_search <group name>');assert.deepEqual(edits[0].buttons,[]);
  const context={senderId:'111',accountId:'default',sessionKey:'agent:main:telegram:direct:111',args:'garden'};
  const found=await flow.onSearch(context);assert.equal(found.channelData.telegram.buttons[0][0].text,'Garden Group');
  await flow.onButton(button('g:j1:0'));assert.match(edits.at(-1).text,/Garden Group/);assert.equal(cron.updates.length,0);
  assert.match((await flow.onSearch({...context,sessionKey:'agent:main:telegram:direct:222'})).text,/No reminder/);
  assert.match((await flow.onSearch({...context,accountId:'other'})).text,/No reminder/);
});
