// @ts-nocheck
// Durable callbacks: mutate the exact native reminder; no timers or delayed sends.
import {applyCodeReminderAction,requestCodeReminderRpc} from '/opt/homebrew/lib/node_modules/openclaw/dist/code-reminder-actions.mjs';
const cardLocks=new Map();
async function handle(ctx,api,action) {
 const key=JSON.stringify([ctx.accountId,String(ctx.callback.chatId),ctx.threadId??null,String(ctx.callback.messageId)]);
 const previous=cardLocks.get(key)??Promise.resolve();let release;const held=new Promise(r=>release=r);cardLocks.set(key,held);
 await previous.catch(()=>{});
 try{return await applyAndDisplay(ctx,api,action);}finally{release();if(cardLocks.get(key)===held)cardLocks.delete(key);}
}
async function applyAndDisplay(ctx,api,action) {
 if(ctx.callback.payload==='__noop')return {handled:true};
 const minutes=action==='snooze'?Number(ctx.callback.payload.split(':')[0]):undefined;
 let result;
 try {
  result=await applyCodeReminderAction(ctx,requestCodeReminderRpc,action,minutes);
 } catch(error) {
  api.logger.warn('meal-reminders: action not confirmed: '+String(error?.message??error).slice(0,240));
  const allowed=/^(This (?:button|older card|reminder|is an older)|The (?:saved reminder|reminder changed)|Unsupported reminder action|Reminder controls)/;
  const reason=allowed.test(error?.message??'')?error.message:'The change was not confirmed. Please try again.';
  const base=(ctx.callback.messageText??'Reminder').split('\n\nAction not applied:')[0];
  try{await ctx.respond.editMessage({text:(base+'\n\nAction not applied: '+reason).slice(0,600)});}catch{api.logger.warn('meal-reminders: unable to show action status');}
  return {handled:true};
 }
 try {
  await ctx.respond.editMessage({text:result.message,...result.action==='complete'?{buttons:[[{text:'✅ Completed',callback_data:'meal-done:__noop',style:'success'}]]}:{}});
 } catch {api.logger.warn('meal-reminders: reminder change saved, card edit failed');}
 return {handled:true};
}
export default {register(api){
 api.registerInteractiveHandler({channel:'telegram',namespace:'meal-snooze',handler:ctx=>handle(ctx,api,'snooze')});
 api.registerInteractiveHandler({channel:'telegram',namespace:'meal-done',handler:ctx=>handle(ctx,api,'complete')});
}};
