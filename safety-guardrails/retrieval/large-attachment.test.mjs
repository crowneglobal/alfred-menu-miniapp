import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, stat, access, symlink } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createAttachmentSpool, isAttachmentSpool } from './attachment-spool.mjs';
import { createTelegramSourceHistory } from './index.mjs';
import { WORKER_SOURCE } from './worker-source.mjs';
const python='/Users/alfredo/AlfredCode/Alfred-System/local-stack/venvs/alfred/bin/python';
test('private spool hashes, copies, refuses forged paths and cleans',async()=>{
 const s=await createAttachmentSpool();try {
 assert.equal(isAttachmentSpool({path:s.path}),false);
 await writeFile(s.path,'abc',{mode:0o600});
 assert.equal((await s.inspect(3)).sha256,'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
 await s.copyTo(s.path+'.copy');assert.equal(await readFile(s.path+'.copy','utf8'),'abc');
 assert.equal((await stat(s.path+'.copy')).mode&0o777,0o600);
 await assert.rejects(s.copyTo(s.path+'.copy'),/EEXIST/);assert.equal(await readFile(s.path+'.copy','utf8'),'abc');
 await assert.rejects(s.inspect(4),/SIZE_CHANGED/);
 }finally{await s.cleanup();}await assert.rejects(access(s.path));
});
test('worker streams exact largest original size, inclusive 20MiB, denies wrong author/topic and cleans overflow',()=>{
 execFileSync(python,['-c',WORKER_SOURCE+`
from telethon import types
from types import SimpleNamespace as N
from datetime import datetime, timezone
import tempfile,os
class C:
 def __init__(self,size):self.size=size;self.owner=6623841750;self.topic=10;self.downloads=0;self.extra=0
 async def get_me(self):return N(id=6623841750,bot=False)
 async def get_entity(self,p):return types.Channel(id=123,title='fixture',photo=types.ChatPhotoEmpty(),date=datetime.now(timezone.utc),megagroup=True,forum=True)
 async def __call__(self,r):return N(full_chat=N(migrated_from_chat_id=None))
 async def get_messages(self,c,**opts):return [N(id=12,date=datetime.now(timezone.utc),peer_id=types.PeerChannel(123),reply_to=N(forum_topic=True,reply_to_top_id=self.topic,reply_to_msg_id=self.topic),file=N(name='x.pdf',mime_type='application/pdf',size=self.size),photo=None,sender=N(first_name='F',last_name='',bot=False),sender_id=self.owner,message='',reply_to_msg_id=self.topic,entities=[])]
 async def download_media(self,m,file):
  self.downloads+=1;remaining=self.size+self.extra
  while remaining:
   chunk=b'x'*min(remaining,65536);file.write(chunk);remaining-=len(chunk)
async def check():
 global DOWNLOAD_PATH
 r={'scope':{'accountId':'default','botUserId':BOT,'chatId':'-1000000000123','threadId':10,'senderId':'6623841750'},'action':'download','messageId':12}
 with tempfile.TemporaryDirectory() as d:
  for size in (3,20*1024*1024,20*1024*1024+1,82546526):
   DOWNLOAD_PATH=d+'/'+str(size);c=C(size);result=await retrieve(c,r)
   assert result['downloadedSize']==size and 'dataBase64' not in result
   assert os.stat(DOWNLOAD_PATH).st_size==size and os.stat(DOWNLOAD_PATH).st_mode&0o777==0o600
  for attr,value in [('owner',999),('topic',99)]:
   c=C(3);setattr(c,attr,value);DOWNLOAD_PATH=d+'/denied'
   try:await retrieve(c,r)
   except ValueError as e:assert str(e)=='ATTACHMENT_UNAVAILABLE'
   else:raise AssertionError('scope bypass')
   assert c.downloads==0 and not os.path.exists(DOWNLOAD_PATH)
  c=C(3);c.extra=1;DOWNLOAD_PATH=d+'/overflow'
  try:await retrieve(c,r)
  except ValueError as e:assert str(e)=='ATTACHMENT_SIZE_CHANGED'
  else:raise AssertionError('unbounded write')
  c=C(2*1024*1024*1024+1);DOWNLOAD_PATH=d+'/large'
  try:await retrieve(c,r)
  except ValueError as e:assert str(e)=='ATTACHMENT_TOO_LARGE'
  else:raise AssertionError('no resource bound')
  assert c.downloads==0
asyncio.run(check())
`],{timeout:15000});
});
test('reader reauthorizes before publication and cleans spool on denied result',async()=>{
 for(const denied of [false,true]){
 const spool=await createAttachmentSpool();await writeFile(spool.path,'abc',{mode:0o600});let published=0;
 const s={accountId:'default',botUserId:1675873115,chatId:'-100123',threadId:10,senderId:'6623841750',sessionKey:'fixture',assertCurrent(){}};
 const m={messageId:12,chatId:s.chatId,sourceChatId:s.chatId,phase:'current',botUserId:s.botUserId,topicVerified:true,threadId:10,senderId:s.senderId,attachment:{size:3},body:''};
 const reader=createTelegramSourceHistory({authorizeCurrent:async()=>s,authorizeMessage:async()=>true,reauthorizeCurrent:async()=>!denied,publishAttachment:async(source)=>{assert.equal(isAttachmentSpool(source),true);published++;return {path:'fixture'};},cursorKey:'fixture',run:async()=>({ownerId:Number(s.senderId),botUserId:s.botUserId,chatId:s.chatId,sourceChatId:s.chatId,phase:'current',messages:[m],examinedCount:1,downloadedSize:3,attachmentSpool:spool})});
 if(denied)await assert.rejects(reader({action:'download',messageId:12}),/CURRENT_POLICY_DENIED/);else assert.equal((await reader({action:'download',messageId:12})).attachment.size,3);
 assert.equal(published,denied?0:1);await assert.rejects(access(spool.path));
 }
});
test('fixed runner keeps bytes off stdout and cleans worker errors',async()=>{
 const {runFixedSource}=await import('./fixed-source.mjs');
 const {EventEmitter}=await import('node:events');const {PassThrough,Writable}=await import('node:stream');
 for(const failure of [false,true]){
 let path;
 const spawnProcess=()=>{
  const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.kill=()=>{};
  child.stdin=new Writable({write(chunk,_encoding,done){
   const script=chunk.toString();path=JSON.parse(script.split('\n')[0].slice('DOWNLOAD_PATH = '.length));
   writeFile(path,'abc',{mode:0o600}).then(()=>{child.stdout.emit('data',Buffer.from(JSON.stringify(failure?{error:'ATTACHMENT_SIZE_CHANGED'}:{downloadedSize:3})));child.emit('close',0);done();},done);
  }});return child;
 };
 const promise=runFixedSource({action:'download',scope:{botUserId:1675873115}},{spawnProcess});
 if(failure){await assert.rejects(promise,/SIZE_CHANGED/);await assert.rejects(access(path));}
 else{const result=await promise;assert.equal(isAttachmentSpool(result.attachmentSpool),true);assert.equal(result.dataBase64,undefined);await result.attachmentSpool.cleanup();await assert.rejects(access(path));}
 }
});
