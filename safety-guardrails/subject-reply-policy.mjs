import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {homedir} from 'node:os';
const owners=new Set(['1078092674','6623841750']);
const named=/(?:^|[^\p{L}\p{N}_])@?(?:alfred4bot|alfred|codex)(?=$|[^\p{L}\p{N}_])/iu;
const always=[['-1004404212287','38'],['-1001951789044',null],['-1003962038948',null]];
export function sourceOf(event) {
 const n=event?.ctx;
 if(!n||event.isTailDispatch||n.InternalTurnSource!==undefined||['inter_session','internal_system'].includes(n.InputProvenance?.kind)||n.InboundAccessAuthorized!==true||!owners.has(String(n.SenderId))||n.SenderIsBot===true||n.IsBot===true||n.AccountId!=='default'||(n.OriginatingChannel??n.Surface??n.Provider)!=='telegram')return null;
 const match=/^agent:[^:]+:telegram:group:(-\d+)(?::topic:(\d+))?$/.exec(n.SessionKey??'');
 if(!match||event.sessionKey&&event.sessionKey!==n.SessionKey)return null;
 const id=String(n.MessageSidFull??n.MessageSid??'');if(!/^\d+$/.test(id))return null;
 const chat=match[1],topic=match[2]??'';
 if(n.MessageThreadId!=null&&String(n.MessageThreadId)!==topic)return null;
 const text=[n.BodyForCommands,n.RawBody,n.Body].find(v=>typeof v==='string'&&v.trim())??'';
 const guestReply=Boolean(n.ReplyToId)&&/⭑/.test(n.ReplyToBody??'');
 const exempt=always.some(([c,t])=>c===chat&&(t===null||t===topic));
 return {sessionKey:n.SessionKey,runId:event.runId,chat,topic,messageId:id,senderId:String(n.SenderId),blocked:guestReply&&!named.test(text)&&!exempt};
}
export function cleanSubjectSuffix(text,source,ledger) {
 if(typeof text!=='string')return text;
 const match=/\s*\(?#((?:T\d+)|(?:[1-9]\d*[A-Z]+))\)?\s*$/.exec(text);
 if(!match)return text;
 const valid=ledger.tasks?.some(t=>t.origin?.accountId==='default'&&t.origin.chatId===source.chat&&String(t.origin.topicId??'')===source.topic&&t.origin.messageId===source.messageId&&
   (t.reference===match[1]||match[1].startsWith('T')&&t.subjectId===100000+Number(match[1].slice(1))));
 return valid?text:text.slice(0,match.index).trimEnd();
}
export function registerSubjectReplyPolicy(api,{readLedger=()=>JSON.parse(readFileSync(join(homedir(),'AlfredCode/Alfred-System','alfred-coding-bridge','tasks.json'),'utf8')),log=()=>{}}={}) {
 const runs=new Map();
 const find=(event,ctx)=>{
  const runId=event?.runId??ctx?.runId,source=runId&&runs.get(runId);
  if(!source||source.sessionKey!==(event?.sessionKey??ctx?.sessionKey)||Date.now()-source.at>3600000)return null;
  return source;
 };
 const clean=(text,source)=>{let ledger;try{ledger=readLedger();}catch{ledger={tasks:[]};}return cleanSubjectSuffix(text,source,ledger);};
 api.on('reply_dispatch',(event,ctx)=>{
  const source=sourceOf(event);if(!source)return;
  if(source.runId)runs.set(source.runId,{...source,at:Date.now()});
  for(const [id,s] of runs)if(Date.now()-s.at>3600000)runs.delete(id);
  if(!source.blocked)return;
  log({event:'guest_reply_silenced',messageId:source.messageId,chat:source.chat,topic:source.topic});
  ctx.recordProcessed('completed',{reason:'guest_relay_reply_not_addressed_to_alfred'});ctx.markIdle('message_completed');
  return {handled:true,queuedFinal:false,counts:{tool:0,block:0,final:0}};
 },{priority:2000,eligibleDispatchKinds:['agent']});
 api.on('reply_payload_sending',(event,ctx)=>{
  const source=find(event,ctx);if(!source||(event.channel??ctx.channelId)!=='telegram'||ctx.accountId&&ctx.accountId!=='default')return;
  const destination=/^(?:telegram:)?(?:group:)?(-\d+)(?::(?:topic:)?(\d+))?$/.exec(String(ctx.conversationId??''));
  if(!destination||destination[1]!==source.chat||destination[2]!==undefined&&destination[2]!==source.topic)return;
  if(source.blocked)return {cancel:true,reason:'guest_relay_reply_not_addressed_to_alfred'};
  const payload={...event.payload,text:clean(event.payload?.text,source),replyToId:source.messageId};
  return {payload};
 },{priority:2000});
 api.on('before_tool_call',(event,ctx)=>{
  if(event.toolName!=='message'||event.params?.action!=='send')return;
  const source=find(event,ctx);if(!source)return;
  const p=event.params; if(p.accountId&&p.accountId!=='default')return; const target=String(p.target??p.to??'');
  const match=/^(?:telegram:)?(?:group:)?(-\d+)(?::(?:topic:)?(\d+))?$/.exec(target);
  if(!match||match[1]!==source.chat||(p.threadId??match[2])!=null&&String(p.threadId??match[2])!==source.topic||p.channel&&p.channel!=='telegram')return;
  if(source.blocked)return {block:true,blockReason:'Guest conversation was not addressed to Alfred'};
  return {params:{...p,message:clean(p.message,source),replyTo:source.messageId,...(source.topic?{threadId:source.topic}:{})}};
 },{priority:2000});
}
