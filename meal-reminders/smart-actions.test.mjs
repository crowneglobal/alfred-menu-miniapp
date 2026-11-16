import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createSmartReminderActions,smartButtons,holdUntil,holdTrigger} from './smart-actions.mjs';
import {readRecord,renderRecord,payloadForRecord,assertCodeReminderWrite,validateRecord,evaluateCodeReminderTrigger} from '/opt/homebrew/lib/node_modules/openclaw/dist/code-reminder-record.mjs';
import {formatReminderCardDetails} from '/opt/homebrew/lib/node_modules/openclaw/dist/reminder-card-presentation.mjs';

// Fake scheduler and fake card store only. No real reminder is read or changed.
const NOW=Date.parse('2026-11-16T15:05:00Z'), RUN=NOW-300000, BOT='1675873115';
function world(overrides={}) {
  const record={version:1,text:'Upwork chargeback follow-up.',replyToId:'3399',presentation:smartButtons()};
  let job={id:'d06b8c0e-9320-4787-8910-a8041564be7c',name:'Upwork chargeback',enabled:true,agentId:'main',sessionTarget:'isolated',wakeMode:'next-heartbeat',
    schedule:{kind:'cron',expr:'0 9 * * *',tz:'America/Costa_Rica'},delivery:{mode:'announce',channel:'telegram',to:'-1001645609963',accountId:'default'},
    payload:payloadForRecord(record),configRevision:'sha256:rev1',state:{lastRunAtMs:RUN,lastRunStatus:'ok'},...overrides.job};
  const calls=[];
  const rpc=async(method,params)=>{
    calls.push([method,params]);
    if(method==='cron.get')return structuredClone(job);
    if(params.expectedConfigRevision!==job.configRevision)throw Error('revision changed');
    const next={...job,...params.patch};
    assertCodeReminderWrite(job,next);   // the real scheduler guard
    job={...next,configRevision:'sha256:rev'+(calls.length+1)};
    return {configRevision:job.configRevision};
  };
  const tapLog=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'smart-rem-')),'taps.jsonl');
  const bound={status:'bound',botId:BOT,jobId:job.id,runStartedAt:RUN,...overrides.binding};
  const actions=createSmartReminderActions({lookup:()=>overrides.unbound?null:bound,rpc,resolveBot:()=>BOT,readRecord,renderRecord,formatDetails:formatReminderCardDetails,now:()=>NOW,tapLog});
  const ctx={channel:'telegram',accountId:'default',senderId:'1078092674',auth:{isAuthorizedSender:overrides.unauthorized?false:true},callbackId:'cb1',
    callback:{chatId:'-1001645609963',messageId:3417,payload:'3',messageText:'x'}};
  return {actions,ctx,calls,job:()=>job,taps:()=>fs.existsSync(tapLog)?fs.readFileSync(tapLog,'utf8').trim().split('\n').map(JSON.parse):[]};
}

test('the button rows are valid saved reminder buttons',()=>{
  const r=validateRecord({version:1,text:'x',presentation:smartButtons()});
  assert.deepEqual(r.presentation.blocks.map(b=>b.buttons.map(x=>x.label)),[['Snooze 30 min','3 days','1 week'],['Alfred, do it','Done'],['Helpful','Not helpful']]);
});

test('"3 days" holds the reminder so it skips two mornings and fires on the third',async()=>{
  const w=world();
  const out=await w.actions.hold(w.ctx,3);
  assert.equal(out.until,'2026-11-19T03:05:00Z');
  assert.deepEqual(w.job().trigger,holdTrigger('2026-11-19T03:05:00Z'));
  const nineAm=day=>Date.parse(`2026-11-${day}T15:00:00Z`);
  assert.equal(evaluateCodeReminderTrigger(w.job(),nineAm(17)).fire,false);
  assert.equal(evaluateCodeReminderTrigger(w.job(),nineAm(18)).fire,false);
  assert.equal(evaluateCodeReminderTrigger(w.job(),nineAm(19)).fire,true);
  assert.match(out.message,/^Upwork chargeback follow-up\.\n\nNext reminder moved to after Wed, Nov 18, 9:05 PM\.\n\nℹ️ .*Held until/);
  assert.equal(out.buttons.length,3,'the card keeps its buttons');
  assert.equal(w.job().enabled,true);
  assert.deepEqual(w.taps().map(t=>[t.action,t.days,t.senderId]),[['hold',3,'1078092674']]);
});

test('Done stops the reminder and a second tap changes nothing',async()=>{
  const w=world();
  const first=await w.actions.done(w.ctx);
  assert.equal(w.job().enabled,false);
  assert.match(first.message,/Marked done\. This reminder is stopped\./);
  const updates=w.calls.filter(c=>c[0]==='cron.update').length;
  const second=await w.actions.done(w.ctx);
  assert.equal(second.duplicate,true);
  assert.equal(w.calls.filter(c=>c[0]==='cron.update').length,updates);
  assert.equal(w.taps().length,1);
});

test('thumbs are saved and never change the reminder',async()=>{
  const w=world();
  await w.actions.vote(w.ctx,'up'); await w.actions.vote(w.ctx,'down');
  assert.deepEqual(w.taps().map(t=>t.action),['up','down']);
  assert.equal(w.calls.length,0);
});

test('refusals: stranger, unlinked card, old card, odd length, one-time reminder',async()=>{
  await assert.rejects(world({unauthorized:true}).actions.hold(world({unauthorized:true}).ctx,3),/authorized sender/);
  const unbound=world({unbound:true}); await assert.rejects(unbound.actions.hold(unbound.ctx,3),/no verified reminder link/);
  const old=world({binding:{runStartedAt:RUN-86400000}}); await assert.rejects(old.actions.hold(old.ctx,3),/older occurrence/);
  const odd=world(); await assert.rejects(odd.actions.hold(odd.ctx,2),/Unsupported reminder action/);
  const once=world({job:{trigger:{script:'return {fire: Date.now() >= Date.parse("2026-11-01T00:00:00Z")};',once:true}}});
  await assert.rejects(once.actions.hold(once.ctx,3),/one-time delivery/);
  for(const w of [old,odd,once]) assert.equal(w.calls.filter(c=>c[0]==='cron.update').length,0);
});

test('hold time math',()=>{ assert.equal(holdUntil(NOW,7),'2026-11-23T03:05:00Z'); });

test('"Alfred, do it" hands the reminder to Alfred as a job and changes nothing on the reminder',async()=>{
  const w=world();
  const out=await w.actions.unblock(w.ctx);
  assert.match(out.submitText,/^Alfred, this reminder keeps coming back without progress: "Upwork chargeback follow-up\."/);
  assert.match(out.submitText,/do every part you can do yourself right now/);
  assert.equal(w.calls.filter(c=>c[0]==='cron.update').length,0);
  assert.deepEqual(w.taps().map(t=>t.action),['unblock']);
  const stranger=world({unauthorized:true}); await assert.rejects(stranger.actions.unblock(stranger.ctx),/authorized sender/);
});
