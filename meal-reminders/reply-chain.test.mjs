import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createReplyChain,daysFromText,shortReminderText,BLOCKER_ASK} from './reply-chain.mjs';
import {readRecord,payloadForRecord,assertCodeReminderWrite,evaluateCodeReminderTrigger} from '/opt/homebrew/lib/node_modules/openclaw/dist/code-reminder-record.mjs';

// Fake scheduler and fake card store only. No real reminder or chat is touched.
const NOW=Date.parse('2026-11-16T15:05:00Z'), BOT='1675873115', CHAT='-1001645609963', JOB='d06b8c0e-9320-4787-8910-a8041564be7c';
function world() {
  let job={id:JOB,name:'Upwork',enabled:true,agentId:'main',sessionTarget:'isolated',wakeMode:'next-heartbeat',schedule:{kind:'cron',expr:'0 9 * * *',tz:'America/Costa_Rica'},
    delivery:{mode:'announce',channel:'telegram',to:CHAT,accountId:'default'},payload:payloadForRecord({version:1,text:'Upwork follow-up.',replyToId:'3399'}),configRevision:'sha256:r1',state:{}};
  let n=1; const updates=[];
  const rpc=async(method,params)=>{ if(method==='cron.get')return structuredClone(job);
    if(params.expectedConfigRevision!==job.configRevision)throw Error('revision changed');
    const next={...job,...params.patch}; assertCodeReminderWrite(job,next); job={...next,configRevision:'sha256:r'+(++n)}; updates.push(params.patch); return {configRevision:job.configRevision}; };
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'chain-'));
  const chain=createReplyChain({lookup:i=>i.messageId==='3417'&&i.to===CHAT?{status:'bound',botId:BOT,jobId:JOB}:null,rpc,resolveBot:()=>BOT,readRecord,payloadForRecord,now:()=>NOW,file:path.join(dir,'chain.json'),tapLog:path.join(dir,'taps.jsonl')});
  const ctx={channelId:'telegram',accountId:'default',conversationId:'telegram:'+CHAT};
  return {chain,ctx,updates,job:()=>job,record:()=>readRecord(job),dir};
}

test('a reply to the reminder card becomes the next reminder\'s swipe-reply target',async()=>{
  const w=world();
  await w.chain.onReceived({messageId:'3418',replyToId:'3417',content:'Alfred didn’t list next steps.',senderId:'1078092674',sessionKey:'s1'},w.ctx);
  assert.equal(w.record().replyToId,'3418');
  assert.equal(w.record().text,'Upwork follow-up.');
  assert.equal(w.job().trigger,undefined,'no date words, no hold');
});

test('Alfred\'s answer in that thread, then a reply to the answer, each become the last action',async()=>{
  const w=world();
  await w.chain.onReceived({messageId:'3418',replyToId:'3417',content:'next steps?',sessionKey:'s1'},w.ctx);
  await w.chain.onSent({to:'telegram:'+CHAT,success:true,messageId:'3419',sessionKey:'s1'});
  assert.equal(w.record().replyToId,'3419');
  await w.chain.onReceived({messageId:'3425',replyToId:'3419',content:'ok',sessionKey:'s2'},w.ctx);
  assert.equal(w.record().replyToId,'3425','a reply further down the thread is still linked');
});

test('"get back to you in 3 days" moves the next reminder three days out',async()=>{
  const w=world();
  const out=await w.chain.onReceived({messageId:'3418',replyToId:'3417',content:'I will work on it and get back to you in 3 days',senderId:'555'},w.ctx);
  assert.equal(out.until,'2026-11-19T03:05:00Z');
  assert.equal(evaluateCodeReminderTrigger(w.job(),Date.parse('2026-11-18T15:00:00Z')).fire,false);
  assert.equal(evaluateCodeReminderTrigger(w.job(),Date.parse('2026-11-19T15:00:00Z')).fire,true);
  assert.equal(w.record().replyToId,'3418');
  const taps=fs.readFileSync(path.join(w.dir,'taps.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(taps.map(t=>[t.action,t.days,t.senderId]),[['auto-hold',3,'555']]);
});

test('unrelated messages change nothing',async()=>{
  const w=world();
  await w.chain.onReceived({messageId:'10',replyToId:'9',content:'in 3 days'},w.ctx);                         // reply to some other message
  await w.chain.onReceived({messageId:'11',content:'in 3 days'},w.ctx);                                       // not a reply
  await w.chain.onReceived({messageId:'12',replyToId:'3417',content:'in 3 days'},{...w.ctx,conversationId:'telegram:-1002133968258'}); // other chat
  await w.chain.onSent({to:'telegram:'+CHAT,success:true,messageId:'13',sessionKey:'nobody'});
  assert.equal(w.updates.length,0);
});

test('date wording',()=>{
  for(const [text,days] of [['back in 3 days',3],['en dos semanas te aviso',14],['in a week',7],['dentro de 5 días',5],['next week',7],['la próxima semana',7],
    ['tomorrow',null],['en la mañana',null],['3 days ago it broke',null],['in 90 days',null],['print 3 days',null]])
    assert.equal(daysFromText(text),days,text);
});

test('once its thread has moved, a long reminder shrinks to its opening sentence plus the blocker question',async()=>{
  const long='Upwork $429 chargeback follow-up. Alfred: gather the filed Upwork dispute, contract, delivery promises, weekly follow-ups and refund outcome for Peggy. Peggy submits once the evidence is ready. Darren or Peggy, reply when the bank submission is complete so this daily reminder can be stopped.';
  assert.equal(shortReminderText(long),'Upwork $429 chargeback follow-up. '+BLOCKER_ASK);
  assert.equal(shortReminderText('Short one.'),null);
  assert.equal(shortReminderText('Day {N} of the long counter reminder '+'x'.repeat(200)),null,'counters keep their wording');
  assert.equal(shortReminderText(shortReminderText(long)),null,'never shortened twice');
  const w=world();
  // give the fake reminder the long wording, then let someone reply in its thread
  const j=w.job(); j.payload=payloadForRecord({version:1,text:long,replyToId:'3399'});
  await w.chain.onReceived({messageId:'3418',replyToId:'3417',content:'any news?'},w.ctx);
  assert.equal(w.record().text,'Upwork $429 chargeback follow-up. '+BLOCKER_ASK);
  assert.equal(w.record().replyToId,'3418');
  const log=fs.readFileSync(path.join(w.dir,'taps.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(log[0].action,'shortened'); assert.equal(log[0].original,long,'the first wording is kept for undo');
});

test('works when the gateway leaves ctx.channelId empty and puts the reply facts in metadata',async()=>{
  const w=world();
  await w.chain.onReceived({content:'any news?',from:'telegram:'+CHAT,metadata:{provider:'telegram',to:'telegram:'+CHAT,messageId:'3418',replyToId:'3417',senderId:'1078092674'}},{conversationId:'telegram:'+CHAT});
  assert.equal(w.record().replyToId,'3418');
  await w.chain.onReceived({content:'x',metadata:{provider:'whatsapp',messageId:'5',replyToId:'3417'}},{conversationId:'whatsapp:123456789'});
  assert.equal(w.record().replyToId,'3418','other channels are ignored');
});
