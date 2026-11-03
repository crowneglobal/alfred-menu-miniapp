import test from 'node:test';import assert from 'node:assert/strict';
import {sourceOf,cleanSubjectSuffix,registerSubjectReplyPolicy} from './subject-reply-policy.mjs';
const sessionKey='agent:main:telegram:group:-1004383395852:topic:2166';
const inbound=(patch={})=>({runId:'run5421',sessionKey,ctx:{SessionKey:sessionKey,InboundAccessAuthorized:true,OriginatingChannel:'telegram',AccountId:'default',SenderId:'1078092674',MessageSid:'5419',MessageThreadId:'2166',RawBody:'Opaa. Nice. Yes we’re going to get lots and lots of people will be sending offers.',ReplyToId:'5413',ReplyToBody:'Alejandro: Failed to recognize ⭑',WasMentioned:true,...patch}});
const setup=()=>{const hooks={},logs=[];registerSubjectReplyPolicy({on:(name,fn)=>hooks[name]=fn},{readLedger:()=>({tasks:[]}),log:x=>logs.push(x)});return {hooks,logs};};
test('exact 5419 guest reply is consumed silently before model or stale addressed windows',()=>{
 const {hooks,logs}=setup(),calls=[];
 const result=hooks.reply_dispatch(inbound(),{recordProcessed:(...x)=>calls.push(x),markIdle:(...x)=>calls.push(x)});
 assert.equal(result.handled,true);assert.equal(result.queuedFinal,false);assert.equal(calls.length,2);assert.equal(logs[0].messageId,'5419');
});
test('explicit Alfred/Codex requests, true assistant replies and approved always-respond scopes remain',()=>{
 for(const patch of [{RawBody:'Alfred explain this'},{RawBody:'Codex fix this'},{ReplyToBody:'Here is the answer.'},{SessionKey:'agent:main:telegram:group:-1004404212287:topic:38',MessageThreadId:'38'}]){
  const e=inbound(patch);e.sessionKey=e.ctx.SessionKey;assert.equal(sourceOf(e).blocked,false);
 }
 assert.equal(sourceOf(inbound({InboundAccessAuthorized:false})),null);
 assert.equal(sourceOf({...inbound(),isTailDispatch:true}),null);
});
test('automatic final gets exact current comment and loses unregistered subject label',()=>{
 const {hooks}=setup();hooks.reply_dispatch(inbound({RawBody:'Alfred what does this mean?'}),{});
 const event={runId:'run5421',sessionKey,channel:'telegram',payload:{text:'Answer. (#1A)',replyToId:'2166'}};
 const ctx={channelId:'telegram',accountId:'default',conversationId:'-1004383395852:topic:2166'};
 assert.deepEqual(hooks.reply_payload_sending(event,ctx),{payload:{text:'Answer.',replyToId:'5419'}});
 assert.equal(hooks.reply_payload_sending({...event,runId:'different'},ctx),undefined);
 assert.equal(hooks.reply_payload_sending(event,{...ctx,conversationId:'-100999'}),undefined);
});
test('message tool keeps other destinations untouched and fixes only exact run source reply',()=>{
 const {hooks}=setup();hooks.reply_dispatch(inbound({RawBody:'Alfred explain'}),{});
 const event={toolName:'message',params:{action:'send',target:'telegram:-1004383395852',threadId:'2166',message:'Answer. (#1A)',replyTo:'2166'}};
 const ctx={runId:'run5421',sessionKey};const r=hooks.before_tool_call(event,ctx);
 assert.equal(r.params.replyTo,'5419');assert.equal(r.params.message,'Answer.');
 const omitted={...event,params:{...event.params,threadId:undefined,replyTo:undefined}};
 assert.equal(hooks.before_tool_call(omitted,ctx).params.threadId,'2166');
 assert.equal(hooks.before_tool_call(omitted,ctx).params.replyTo,'5419');
 assert.equal(hooks.before_tool_call({...event,params:{...event.params,target:'telegram:-100999'}},ctx),undefined);
 assert.equal(hooks.before_tool_call(event,{...ctx,runId:'other'}),undefined);
});
test('only exact source-bound registered labels survive; references quoted inside text remain untouched',()=>{
 const source=sourceOf(inbound()),ledger={tasks:[{subjectId:100001,reference:'1A',origin:{accountId:'default',chatId:source.chat,topicId:source.topic,messageId:source.messageId}}]};
 assert.equal(cleanSubjectSuffix('Answer. (#1A)',source,ledger),'Answer. (#1A)');
 assert.equal(cleanSubjectSuffix('Answer. (#1A)',{...source,messageId:'999'},ledger),'Answer.');
 assert.equal(cleanSubjectSuffix('The example #1A means this.',source,{tasks:[]}),'The example #1A means this.');
});
