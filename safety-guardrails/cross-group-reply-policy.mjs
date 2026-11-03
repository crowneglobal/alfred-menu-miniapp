import {sourceOf} from './subject-reply-policy.mjs';
const reads=new Set(['telegram_account_history','telegram_group_inventory']);
const parse=x=>/^(?:telegram:)?(?:group:)?(-\d+)(?::(?:topic:)?(\d+))?$/.exec(String(x??''));
// Bind cross-group results to the authenticated asking turn, never to source text.
export function registerCrossGroupReplyPolicy(api){
 const runs=new Map();
 const find=(e,c)=>{const s=runs.get(e?.runId??c?.runId);return s&&s.sessionKey===(e?.sessionKey??c?.sessionKey)&&Date.now()-s.at<3600000?s:null;};
 api.on('reply_dispatch',e=>{const s=sourceOf(e);if(s?.runId&&!s.blocked)runs.set(s.runId,{...s,at:Date.now(),protected:false});for(const [id,r] of runs)if(Date.now()-r.at>=3600000)runs.delete(id);},{priority:2500,eligibleDispatchKinds:['agent']});
 api.on('before_tool_call',(e,c)=>{
  const s=find(e,c);if(!s)return;
  if(reads.has(e.toolName)){s.protected=true;return;}
  if(!s.protected)return;
  if(['sessions_send','sessions_spawn'].includes(e.toolName))return{block:true,blockReason:'Cross-group history results must remain in the authenticated asking group.'};
  if(e.toolName!=='message'||e.params?.action!=='send')return;
  const p=e.params,raw=p.target??p.to,match=parse(raw??s.chat);
  for(const value of [p.target,p.to].filter(v=>v!=null)){const m=parse(value);if(!m||m[1]!==s.chat||(m[2]!=null&&m[2]!==s.topic))return{block:true,blockReason:'History destination aliases do not match asking group/topic.'};}
  if((p.channel&&p.channel!=='telegram')||(p.accountId&&p.accountId!=='default')||!match||match[1]!==s.chat||String(p.threadId??match[2]??'')!==s.topic)return{block:true,blockReason:'History reply destination differs from the authenticated asking group/topic.'};
  return{params:{...p,channel:'telegram',accountId:'default',target:`telegram:${s.chat}`,replyTo:s.messageId,...(s.topic?{threadId:s.topic}:{})}};
 },{priority:2500});
 api.on('reply_payload_sending',(e,c)=>{const s=find(e,c);if(!s?.protected)return;const m=parse(c.conversationId);if((e.channel??c.channelId)!=='telegram'||c.accountId&&c.accountId!=='default'||!m||m[1]!==s.chat||(m[2]!=null&&m[2]!==s.topic))return{cancel:true,reason:'history_reply_destination_mismatch'};return{payload:{...e.payload,replyToId:s.messageId}};},{priority:2500});
 api.on('message_sending',(e,c)=>{const s=find(e,c);if(!s?.protected)return;const m=parse(e.to??c.conversationId);if((e.metadata?.channel??c.channelId)!=='telegram'||c.accountId&&c.accountId!=='default'||!m||m[1]!==s.chat||String(e.threadId??m[2]??'')!==s.topic)return{cancel:true,cancelReason:'history_reply_destination_mismatch'};},{priority:2500});
}
