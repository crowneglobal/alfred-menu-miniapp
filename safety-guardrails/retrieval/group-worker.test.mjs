import test from 'node:test';
import {execFileSync} from 'node:child_process';
import {WORKER_SOURCE} from './worker-source.mjs';
test('worker all-topic inventory and pre-download author gate',()=>{execFileSync('/Users/alfredo/AlfredCode/Alfred-System/local-stack/venvs/alfred/bin/python',['-c',WORKER_SOURCE+`
from telethon import types
from types import SimpleNamespace as N
from datetime import datetime, timezone
class C:
 def __init__(self):self.downloads=0;self.opts=None
 async def get_me(self):return N(id=6623841750,bot=False)
 async def get_entity(self,p):return types.Channel(id=123,title='fixture',photo=types.ChatPhotoEmpty(),date=datetime.now(timezone.utc),megagroup=True,forum=True)
 async def __call__(self,r):return N(full_chat=N(migrated_from_chat_id=None))
 async def get_messages(self,c,**opts):
  self.opts=opts
  def m(i,t,owner):return N(id=i,date=datetime.now(timezone.utc),peer_id=types.PeerChannel(123),reply_to=N(forum_topic=True,reply_to_top_id=t,reply_to_msg_id=t),file=N(name='x.pdf',mime_type='application/pdf',size=3),photo=None,sender=N(first_name='F',last_name='',bot=False),sender_id=owner,message='',reply_to_msg_id=t,entities=[])
  rows=[m(5,20,6623841750),m(4,30,999),m(3,40,6623841750)]
  return [x for x in rows if x.id in opts['ids']] if 'ids' in opts else rows
 async def download_media(self,m,file):self.downloads+=1;return b'abc'
async def check():
 c=C();s={'accountId':'default','botUserId':BOT,'chatId':'-1000000000123','threadId':10,'senderId':'6623841750','allTopics':True};r={'scope':s,'action':'read','limit':100}
 a=await retrieve(c,r);assert [x['threadId'] for x in a['messages']]==[20,40];assert 'reply_to' not in c.opts
 s.pop('allTopics');a=await retrieve(c,r);assert a['messages']==[];assert c.opts['reply_to']==10
 s['allTopics']=True;r.update(action='download',messageId=4)
 try:await retrieve(c,r)
 except ValueError as e:assert str(e)=='ATTACHMENT_UNAVAILABLE'
 else:raise AssertionError('wrong author download')
 assert c.downloads==0
 r['messageId']=3;a=await retrieve(c,r);assert a['dataBase64']=='YWJj';assert c.downloads==1
asyncio.run(check())
`],{timeout:5000});});
