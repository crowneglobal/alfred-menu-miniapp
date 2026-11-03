// ALFREDUSERS.md: owners may code; other users may ask questions and read their own messages.
const owners=new Set(['1078092674','6623841750']);
export function registerUserAccessPolicy(api){
 const runs=new Map();
 api.on('reply_dispatch',e=>{const n=e?.ctx,id=String(n?.SenderId??'');if(e.isTailDispatch||n?.InboundAccessAuthorized!==true||n?.SenderIsBot||n?.IsBot||!/^\d+$/.test(id)||!e.runId||!n.SessionKey||n.AccountId!=='default'||(n.OriginatingChannel??n.Surface??n.Provider)!=='telegram')return;runs.set(e.runId,{id,session:n.SessionKey,at:Date.now()});for(const [k,r] of runs)if(Date.now()-r.at>3600000)runs.delete(k);},{priority:9500,eligibleDispatchKinds:['agent']});
 api.on('before_tool_call',(e,c)=>{const r=runs.get(e.runId??c.runId);if(!r||r.session!==(e.sessionKey??c.sessionKey)||owners.has(r.id)||Date.now()-r.at>3600000)return;
  if(['telegram_source_history','web_search','web_fetch'].includes(e.toolName))return;
  // Code-mode orchestration has no host filesystem/network access; nested tools
  // are checked separately. A shell exec has command/cmd, never a code program.
  if(e.toolName==='exec'&&typeof e.params?.code==='string'&&!e.params.command&&!e.params.cmd)return;
  return{block:true,blockReason:'This user may ask questions or retrieve their own messages. Coding, files, commands, other-user history and outbound actions require owner authorization.'};
 },{priority:9500});
}
