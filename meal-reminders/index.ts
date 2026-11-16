// @ts-nocheck
// Durable callbacks: mutate the exact native reminder; no timers or delayed sends.
import {applyCodeReminderAction,requestCodeReminderRpc} from '/opt/homebrew/lib/node_modules/openclaw/dist/code-reminder-actions.mjs';
import {readRecord,renderRecord} from '/opt/homebrew/lib/node_modules/openclaw/dist/code-reminder-record.mjs';
import {formatReminderCardDetails} from '/opt/homebrew/lib/node_modules/openclaw/dist/reminder-card-presentation.mjs';
import {lookupReminderMessage} from '/opt/homebrew/lib/node_modules/openclaw/dist/reminder-message-binding.mjs';
import {r as getRuntimeConfig} from '/opt/homebrew/lib/node_modules/openclaw/dist/io.runtime-BOdk1dW9.mjs';
import {a as resolveTelegramAccount} from '/opt/homebrew/lib/node_modules/openclaw/dist/accounts-CNK3nIbK.mjs';
import {n as botIdFromToken} from '/opt/homebrew/lib/node_modules/openclaw/dist/token-fingerprint-BpDQKiz7.mjs';
import {createSmartReminderActions,smartButtons} from './smart-actions.mjs';
import os from 'node:os';
import path from 'node:path';
// Smart reminder buttons (#1A, 2026-11-16): move the next reminder, mark done, rate it.
const smart=createSmartReminderActions({lookup:lookupReminderMessage,rpc:requestCodeReminderRpc,readRecord,renderRecord,formatDetails:formatReminderCardDetails,
 resolveBot:accountId=>{const a=resolveTelegramAccount({cfg:getRuntimeConfig(),accountId});return a.enabled&&a.accountId===accountId?botIdFromToken(a.token):undefined;},
 tapLog:path.join(os.homedir(),'.openclaw','state','smart-reminders','taps.jsonl')});
const SMART_ALLOWED=/^(This (?:button|older card|reminder|is an older)|The (?:saved reminder|reminder changed)|Unsupported reminder action)/;
async function smartHandle(ctx,api,action) {
 const arg=ctx.callback.payload;
 let result;
 try {
  if(action==='hold')result=await smart.hold(ctx,Number(arg));
  else if(action==='done')result=await smart.done(ctx);
  else result=await smart.vote(ctx,action);
 } catch(error) {
  api.logger.warn('smart-reminders: action not confirmed: '+String(error?.message??error).slice(0,240));
  const reason=SMART_ALLOWED.test(error?.message??'')?error.message:'The change was not confirmed. Please try again.';
  const base=(ctx.callback.messageText??'Reminder').split('\n\nAction not applied:')[0];
  try{await ctx.respond.editMessage({text:(base+'\n\nAction not applied: '+reason).slice(0,3900),buttons:smartKeyboard()});}catch{api.logger.warn('smart-reminders: unable to show action status');}
  return {handled:true};
 }
 try {
  if(result.action==='hold')await ctx.respond.editMessage({text:result.message,buttons:result.buttons??smartKeyboard()});
  else if(result.action==='done')await ctx.respond.editMessage({text:result.message,buttons:[[{text:'Done',callback_data:'meal-done:__noop',style:'success'}]]});
  else await ctx.respond.editButtons({buttons:smartKeyboard(result.action)});
 } catch {api.logger.warn('smart-reminders: change saved, card edit failed');}
 return {handled:true};
}
function smartKeyboard(voted) {
 return smartButtons().blocks.map(block=>block.buttons.map(b=>({text:voted&&b.value==='rem-'+voted+':vote'?'Saved: '+b.label:b.label,callback_data:b.value,...b.style?{style:b.style}:{}})));
}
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
 api.registerInteractiveHandler({channel:'telegram',namespace:'rem-snooze',handler:async ctx=>{const out=await handle(ctx,api,'snooze');try{smart.noteSnooze(ctx,null,Number(ctx.callback.payload.split(':')[0]));}catch{}return out;}});
 for(const [namespace,action] of [['rem-hold','hold'],['rem-done','done'],['rem-up','up'],['rem-down','down']])
  api.registerInteractiveHandler({channel:'telegram',namespace,handler:ctx=>smartHandle(ctx,api,action)});
}};
