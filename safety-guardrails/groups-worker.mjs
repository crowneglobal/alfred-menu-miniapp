import { WORKER_SOURCE as CONNECTION } from './retrieval/worker-source.mjs';
// I3: owner-only group inventory, appended to the fixed owner-session connection worker.
// Lists the connected owner's own groups (no messages). Read-only: no sends, joins or DB writes.
export const WORKER_SOURCE = CONNECTION + '\n' + String.raw`
# Appended: owner-only group inventory protocol (I3). Overrides validate/retrieve/main.
def validate(r):
    if set(r)-{'scope','action','groupId','pinSha256','text'}:raise ValueError('INVALID_REQUEST')
    s=r['scope']
    if set(s)!={'accountId','botUserId','chatId','threadId','senderId'} or not str(s['senderId']).isdigit() or int(s['senderId']) not in OWNERS or s['botUserId']!=BOT or str(s['chatId'])!=str(s['senderId']) or s['threadId'] is not None:raise ValueError('OWNER_PRIVATE_SCOPE_REQUIRED')
    if r.get('action') not in ('groups','role','editpin'):raise ValueError('INVALID_ACTION')
    if r['action']=='editpin' and (not isinstance(r.get('pinSha256'),str) or len(r['pinSha256'])!=64 or not isinstance(r.get('text'),str) or not 1<=len(r['text'])<=500):raise ValueError('INVALID_EDIT')
    if r['action']=='role' and not (str(r.get('groupId','')).startswith('-') and str(r['groupId'])[1:].isdigit()):raise ValueError('GROUP_REQUIRED')
    return s

def role_of(e):
    if getattr(e,'creator',False):return 'creator'
    return 'admin' if getattr(e,'admin_rights',None) else 'member'

async def retrieve(c,r):
    from telethon import types,utils
    s=validate(r);me=await c.get_me()
    if not me or me.id!=int(s['senderId']) or me.bot:raise ValueError('OWNER_SESSION_UNAUTHORIZED')
    # Big accounts (1,000+ groups) hit Telegram's paging rate limit; wait it out instead of failing.
    c.flood_sleep_threshold=180
    if r['action']=='editpin':
        # P7: rewrite the owner's own PIN message in their private chat with Alfred (the bot can't edit it).
        # The PIN itself never reaches this worker: the message is matched by the SHA-256 of its text.
        import hashlib,datetime
        bot=await c.get_entity('Alfred4bot')
        if getattr(bot,'id',None)!=BOT:raise ValueError('BOT_MISMATCH')
        cutoff=datetime.datetime.now(datetime.timezone.utc)-datetime.timedelta(minutes=10)
        for m in await c.get_messages(bot,limit=15):
            if m and m.out and m.date>=cutoff and hashlib.sha256((m.message or '').strip().encode()).hexdigest()==r['pinSha256']:
                await c.edit_message(bot,m,r['text'])
                return {'ownerId':me.id,'botUserId':BOT,'edited':True}
        return {'ownerId':me.id,'botUserId':BOT,'edited':False}
    if r['action']=='role':
        # The owner's own role in one group, as their account sees it (bots can't see hidden admins).
        from telethon import functions
        try:
            e=await c.get_entity(int(r['groupId']))
            if isinstance(e,types.Channel):
                p=(await c(functions.channels.GetParticipantRequest(e,types.InputPeerSelf()))).participant
                role='creator' if isinstance(p,types.ChannelParticipantCreator) else 'admin' if isinstance(p,types.ChannelParticipantAdmin) else 'member'
            else:
                full=await c(functions.messages.GetFullChatRequest(e.id))
                me_p=next((x for x in full.full_chat.participants.participants if getattr(x,'user_id',None)==me.id),None)
                role='creator' if isinstance(me_p,types.ChatParticipantCreator) else 'admin' if isinstance(me_p,types.ChatParticipantAdmin) else 'member' if me_p else 'none'
        except Exception as e:
            if type(e).__name__ in ('UserNotParticipantError','ChannelPrivateError','ChatAdminRequiredError','ValueError'):role='none'
            else:raise
        return {'ownerId':me.id,'botUserId':BOT,'groupId':str(r['groupId']),'role':role}
    groups=[]
    async for d in c.iter_dialogs(ignore_migrated=True):
        e=d.entity
        if isinstance(e,types.Chat):
            if getattr(e,'deactivated',False) or getattr(e,'left',False):continue
            kind='group';joined=None
        elif isinstance(e,types.Channel) and getattr(e,'megagroup',False):
            if getattr(e,'left',False):continue
            # For supergroups Telegram's date is when this account joined.
            kind='supergroup';joined=e.date.isoformat() if getattr(e,'date',None) else None
        else:continue
        groups.append({'chatId':str(utils.get_peer_id(e)),'title':e.title or '','kind':kind,'forum':bool(getattr(e,'forum',False)),
          'members':getattr(e,'participants_count',None),'role':role_of(e),'joinedAt':joined,'username':getattr(e,'username',None)})
    return {'ownerId':me.id,'botUserId':BOT,'groups':groups}

async def main(r):
    # 1,000+ dialogs page in batches of 100 with rate-limit waits; allow up to 10 minutes.
    try:print(json.dumps(await asyncio.wait_for(run(r),600),ensure_ascii=False))
    except ValueError as e:
        code=str(e);print(json.dumps({'error':code if code.isupper() and code.replace('_','').isalnum() else 'SOURCE_READ_FAILED'}))
    except Exception as e:
        print(json.dumps({'error':source_error_code(e)}))
`;
