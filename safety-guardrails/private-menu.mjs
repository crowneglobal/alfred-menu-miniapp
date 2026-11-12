// Imported by the safety-guardrails extension. No public reply/edit fallback.
import {createHmac} from 'node:crypto';
export function registerPrivateMenus(api, {fetchImpl=globalThis.fetch}={}) {
  api.registerInteractiveHandler({channel:'telegram',namespace:'private-menu',handler:async ctx=>{
    const account=ctx.accountId??'default';
    const tg=api.config?.channels?.telegram;
    const token=tg?.accounts?.[account]?.botToken??(account==='default'?tg?.botToken:null);
    if(typeof token!=='string'||!token)return {handled:true};
    const body=JSON.stringify({payload:ctx.callback?.payload,
      user_id:String(ctx.senderId??''),chat_id:String(ctx.callbackMessage?.chatId??ctx.callback?.chatId??''),
      topic_id:ctx.threadId==null?null:Number(ctx.threadId),callback_id:ctx.callbackId});
    const timestamp=String(Math.floor(Date.now()/1000));
    const signature=createHmac('sha256',token).update(timestamp+'.'+body).digest('hex');
    try {
      const response=await fetchImpl('http://127.0.0.1:8086/api/v1/private-menu/callback',{
        method:'POST',headers:{'content-type':'application/json','x-private-menu-time':timestamp,
        'x-private-menu-signature':signature},body,signal:AbortSignal.timeout(20000)});
      if(!response.ok)api.logger?.warn?.('Private menu callback refused by local adapter');
    }catch{api.logger?.warn?.('Private menu callback adapter unavailable');}
    return {handled:true};
  }});
}
