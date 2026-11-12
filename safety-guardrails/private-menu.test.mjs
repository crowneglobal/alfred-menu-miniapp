import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {registerPrivateMenus} from './private-menu.mjs';
test('forwards signed identity without any public responder calls',async()=>{
 let handler,request;
 const api={config:{channels:{telegram:{botToken:'test-token'}}},
 registerInteractiveHandler:spec=>{assert.equal(spec.namespace,'private-menu');handler=spec.handler;}};
 registerPrivateMenus(api,{fetchImpl:async(url,options)=>{request={url,...options};return {ok:true};}});
 await handler({accountId:'default',senderId:'10',threadId:55,callbackId:'cb',callbackMessage:{chatId:'-1001'},callback:{payload:'opaque:nonce'},respond:new Proxy({},{get(){throw Error('public response attempted');}})});
 assert.equal(request.url,'http://127.0.0.1:8086/api/v1/private-menu/callback');
 assert.deepEqual(JSON.parse(request.body),{payload:'opaque:nonce',user_id:'10',chat_id:'-1001',topic_id:55,callback_id:'cb'});
 assert.equal(request.headers['x-private-menu-signature'],createHmac('sha256','test-token').update(request.headers['x-private-menu-time']+'.'+request.body).digest('hex'));
});
test('failed transport never falls back to public output',async()=>{
 let handler;
 registerPrivateMenus({config:{channels:{telegram:{botToken:'test-token'}}},registerInteractiveHandler:s=>handler=s.handler}, {fetchImpl:async()=>{throw Error('offline');}});
 assert.deepEqual(await handler({senderId:'10',callback:{payload:'a:b'},respond:new Proxy({},{get(){throw Error('public output');}})}),{handled:true});
});
