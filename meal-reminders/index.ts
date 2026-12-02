// @ts-nocheck
// Durable callbacks: mutate the exact native reminder; no timers or delayed sends.
import {applyCodeReminderAction,requestCodeReminderRpc} from '/opt/homebrew/lib/node_modules/openclaw/dist/code-reminder-actions.mjs';
import {readRecord,renderRecord,payloadForRecord} from '/opt/homebrew/lib/node_modules/openclaw/dist/code-reminder-record.mjs';
import {formatReminderCardDetails} from '/opt/homebrew/lib/node_modules/openclaw/dist/reminder-card-presentation.mjs';
import {lookupReminderMessage} from '/opt/homebrew/lib/node_modules/openclaw/dist/reminder-message-binding.mjs';
import {r as getRuntimeConfig} from '/opt/homebrew/lib/node_modules/openclaw/dist/io.runtime-BOdk1dW9.mjs';
import {a as resolveTelegramAccount} from '/opt/homebrew/lib/node_modules/openclaw/dist/accounts-CNK3nIbK.mjs';
import {n as botIdFromToken} from '/opt/homebrew/lib/node_modules/openclaw/dist/token-fingerprint-BpDQKiz7.mjs';
import fs from 'node:fs';
// Plain imports only: the gateway loads add-ons with require(), which refuses a file that
// awaits at the top level (that mistake kept this add-on from loading on 2026-11-18).
import {createSmartReminderActions,smartButtons} from './smart-actions.mjs';
import {createReplyChain} from './reply-chain.mjs';
import {createReminderPolls} from './polls.mjs';
import os from 'node:os';
import path from 'node:path';
// Smart reminder buttons (#1A, 2026-11-16): move the next reminder, mark done, rate it.
const smart=createSmartReminderActions({lookup:lookupReminderMessage,rpc:requestCodeReminderRpc,readRecord,renderRecord,formatDetails:formatReminderCardDetails,
 resolveBot:accountId=>{const a=resolveTelegramAccount({cfg:getRuntimeConfig(),accountId});return a.enabled&&a.accountId===accountId?botIdFromToken(a.token):undefined;},
 tapLog:path.join(os.homedir(),'AlfredCode/Alfred-System','state','smart-reminders','taps.jsonl')});
const smartBot=accountId=>{const a=resolveTelegramAccount({cfg:getRuntimeConfig(),accountId});return a.enabled&&a.accountId===accountId?botIdFromToken(a.token):undefined;};
const smartState=path.join(os.homedir(),'AlfredCode/Alfred-System','state','smart-reminders');
const SMART_ALLOWED=/^(This (?:button|older card|reminder|is an older)|The (?:saved reminder|reminder changed)|Unsupported reminder action)/;
async function smartHandle(ctx,api,action) {
 const arg=ctx.callback.payload;
 let result;
 try {
  if(action==='hold')result=await smart.hold(ctx,Number(arg));
  else if(action==='done')result=await smart.done(ctx);
  else if(action==='unblock')result=await smart.unblock(ctx);
  else result=await smart.vote(ctx,action);
 } catch(error) {
  api.logger.warn('smart-reminders: action not confirmed: '+String(error?.message??error).slice(0,240));
  const reason=SMART_ALLOWED.test(error?.message??'')?error.message:'The change was not confirmed. Please try again.';
  const base=(ctx.callback.messageText??'Reminder').split('\n\nAction not applied:')[0];
  try{await ctx.respond.editMessage({text:(base+'\n\nAction not applied: '+reason).slice(0,3900),buttons:smartKeyboard()});}catch{api.logger.warn('smart-reminders: unable to show action status');}
  return {handled:true};
 }
 if(result.action==='unblock')return {handled:true,submitText:result.submitText};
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
 // Each reminder follows its own thread: the next card swipe-replies to the last action,
 // and "back in 3 days" style replies move the next reminder. Never blocks or posts.
 const chain=createReplyChain({lookup:lookupReminderMessage,rpc:requestCodeReminderRpc,resolveBot:smartBot,readRecord,payloadForRecord,
  file:path.join(smartState,'chain.json'),tapLog:path.join(smartState,'taps.jsonl'),log:m=>api.logger.warn('smart-reminders: '+m)});
 // A reminder that has a poll set for it is followed by that poll, so people answer with one tap.
 // The gateway calls this hook when Telegram has accepted a reminder card.
 const polls=createReminderPolls({file:path.join(smartState,'polls.json'),tapLog:path.join(smartState,'taps.jsonl'),log:m=>api.logger.warn('smart-reminders: '+m)});
 globalThis[Symbol.for('alfred.reminder.accepted')]=event=>{try{polls.onAccepted(event).catch(()=>{});}catch{}};
 let seen=0;
 api.logger.warn('smart-reminders: thread tracker registered');
 try{fs.mkdirSync(smartState,{recursive:true,mode:0o700});fs.writeFileSync(path.join(smartState,'registered.json'),JSON.stringify({at:new Date().toISOString(),pid:process.pid,helpers:'by-change-time'}));}catch(error){api.logger.warn('smart-reminders: marker not written: '+String(error?.message??error).slice(0,120));}
 api.on('message_received',(event,ctx)=>{
  if(seen<3){seen++;api.logger.warn('smart-reminders: received event '+seen+' ctx='+Object.keys(ctx??{}).join(',')+' channel='+String(ctx?.channelId)+' reply='+(event?.replyToId!=null));}
  try{chain.onReceived(event,ctx).catch(error=>api.logger.warn('smart-reminders: tracker failed: '+String(error?.message??error).slice(0,160)));}catch(error){api.logger.warn('smart-reminders: tracker threw: '+String(error?.message??error).slice(0,160));}
 });
 api.on('message_sent',(event)=>{try{chain.onSent(event).catch(()=>{});}catch{}});
 for(const [namespace,action] of [['rem-hold','hold'],['rem-done','done'],['rem-unblock','unblock'],['rem-up','up'],['rem-down','down']])
  api.registerInteractiveHandler({channel:'telegram',namespace,handler:ctx=>smartHandle(ctx,api,action)});
}};
