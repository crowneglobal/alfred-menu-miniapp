import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// S9 (Darren 2026-10-27): owner-level reads beyond the current group (search everything, links to other
// groups), and any owner read by an anonymous admin, need the owner's personal PIN: a secret set once with
// /setpin and entered with /pin in the owner's private chat with Alfred. /setpin and /pin are plugin
// commands, so they bypass the AI: the PIN never reaches the model, its transcript or the AI provider.
// Only a salted scrypt hash is stored. Reset is possible only from Terminal on the Mac mini.
export const ANONYMOUS_ADMIN_ID = '1087968824';
export const OWNER_NAMES = new Map([['1078092674', 'Darren'], ['6623841750', 'Fio']]);
export const PIN_FILE = join(process.env.HOME || '', 'AlfredCode/Alfred-System', 'extensions', 'safety-guardrails', 'owner-pins.json');
// A pending PIN form stays available for 12 hours. This does not widen the
// separate authorization grant, which remains 60 minutes and sliding.
const PENDING_TTL_MS = 12 * 60 * 60_000, GRANT_TTL_MS = 60 * 60_000, PROMPT_GAP_MS = 3 * 60_000, MAX_FAILURES = 5, LOCK_MS = 15 * 60_000;
const COUNTDOWN_STEP_MS = 60_000;
const PIN_APP_URL = 'https://alfred.ai/api/pin/app';
const PIN_START_PREFIX = 'pin_';
// #498A (Darren 2026-11-09): the PIN form opens over the chat that needs it, not in the DM. Telegram allows that
// only through a direct Mini App link (t.me/<bot>/<short name>?startapp=…). The short name comes from config.json
// `pinMiniAppShortName` and must be a BotFather Mini App whose URL is PIN_APP_URL. Unset = the private /start route.
// Read from the editable add-on folder (like PIN_FILE and the guard config), not the live copy, which ships without it.
const GUARD_CONFIG = join(process.env.HOME || '', 'AlfredCode/Alfred-System', 'extensions', 'safety-guardrails', 'config.json');
export const pinMiniAppShortName = (file = process.env.SAFETY_GUARD_CONFIG || GUARD_CONFIG) => {
  try { const name = JSON.parse(readFileSync(file, 'utf8')).pinMiniAppShortName; return /^[A-Za-z0-9_]{3,30}$/.test(String(name ?? '')) ? String(name) : null; }
  catch { return null; }
};
export const pinLaunchUrl = (challenge, shortName = pinMiniAppShortName()) => shortName
  ? `https://t.me/Alfred4bot/${shortName}?startapp=${PIN_START_PREFIX}${challenge}&mode=compact`
  : `https://t.me/Alfred4bot?start=${PIN_START_PREFIX}${challenge}`;
// A retry button re-submits the exact original owner request through OpenClaw's own button hook (submitText).
const RETRY_TTL_MS = 30 * 60_000, LAST_TEXT_TTL_MS = 2 * 60 * 60_000;
export const RETRY_NAMESPACE = 'sgpin';
const PIN_RE = /^\d{6,12}$/;
// #434A (Darren 2026-11-03, 'Why didn't you delete this attempt'): digits sent after the PIN window closed, or with
// the wrong number of digits, are still a PIN attempt. Code handles and removes them; they never reach the model.
// Late digits count as an attempt only within 2 hours of a PIN prompt to that owner.
const ATTEMPT_RE = /^\d{4,12}$/, LATE_ATTEMPT_MS = 2 * 60 * 60_000;
const topicKey = (chatId, threadId) => `${chatId}:${threadId != null && String(threadId) !== '1' ? threadId : ''}`;
const threadParam = threadId => threadId != null && Number(threadId) > 1 ? { message_thread_id: Number(threadId) } : {};
const accessName = value => String(value ?? '')
  .replace(/[\u0000-\u001f\u007f]/g, ' ')
  .replace(/[\"“”]/g, "'")
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, 120) || 'the requested history';
const safeText = (value, limit = 300) => {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
};
const shortName = value => safeText(value, 160).split(/\s+/).filter(Boolean).slice(0, 5).join(' ') || 'the requested chat';
const html = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const ownerMention = ownerId => String(ownerId) === '1078092674'
  ? '<a href="tg://user?id=1078092674">@dro238</a>'
  : String(ownerId) === '6623841750' ? '<a href="tg://user?id=6623841750">Fio</a>' : 'The owner';
const sourceUrl = ({ chatId, threadId, messageId }, privatePeerId = null) => {
  const chat = String(chatId ?? ''), message = String(messageId ?? '');
  if (!/^\d+$/.test(message)) return null;
  if (/^-100\d+$/.test(chat)) {
    const topic = threadId != null && Number(threadId) > 1 ? `${Number(threadId)}/` : '';
    return `https://t.me/c/${chat.slice(4)}/${topic}${message}`;
  }
  return /^[1-9]\d*$/.test(chat) && /^[1-9]\d*$/.test(String(privatePeerId ?? ''))
    ? `tg://openmessage?user_id=${privatePeerId}&message_id=${message}` : null;
};
const safeTelegramUrl = value => /^(?:https:\/\/)?t\.me\/c\/\d{5,}\/\d+(?:\/\d+)?\/?(?:\?.*)?$/.test(String(value ?? '').trim())
  ? String(value).trim().replace(/^t\.me\//, 'https://t.me/') : null;
const sourcePrompt = ({ source, targetGroupTitle, targetUrl, privatePeerId, setup, ownerId }) => {
  const link = sourceUrl(source, privatePeerId);
  if (!link || !safeText(source.text) || !safeText(source.chatName)) return null;
  const topic = safeText(source.topicName) || (source.threadId != null && Number(source.threadId) > 1 ? `Topic ${Number(source.threadId)}` : '');
  const location = topic ? `${safeText(source.chatName)} › ${topic}` : safeText(source.chatName);
  // The linked label is always a verified Telegram group title. Internal access
  // purposes (for example, "reading all authors in this group") never enter this
  // formatter. Cross-group reads supply the title Telegram returned for the
  // target; every other route uses the title of the requesting source group.
  const explicitTarget = safeTelegramUrl(targetUrl);
  if (!setup && !explicitTarget && String(source.chatId).startsWith('-')) {
    return { parse_mode: 'HTML', text: `${ownerMention(ownerId)} Alfred needs to view message history above.` };
  }
  const target = shortName(explicitTarget ? targetGroupTitle : source.chatName);
  const targetLink = explicitTarget || link;
  const requester = ownerMention(ownerId);
  const instruction = setup
    ? 'To keep your history private, pick a PIN of 6 to 12 numbers and just send it to me as your next message.'
    : `${requester} needs to review message history in <a href="${html(targetLink)}">${html(target)}</a>. Tap Submit Pin to open the secure form here.`;
  return {
    parse_mode: 'HTML',
    text: `${instruction}\nRequest: “${html(safeText(source.text))}”\nSource: <a href="${html(link)}">${html(location)}</a>`,
  };
};

export const botToken = cfg => {
  const t = cfg?.channels?.telegram;
  const token = t?.accounts?.default?.botToken ?? t?.botToken;
  return typeof token === 'string' && /^[1-9]\d*:[A-Za-z0-9_-]+$/.test(token) ? token : null;
};
const botPeerId = token => String(token ?? '').split(':', 1)[0].match(/^[1-9]\d*$/)?.[0] ?? null;
async function botCall(fetchImpl, token, method, params) {
  const res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params), redirect: 'error', signal: AbortSignal.timeout(10_000) });
  const body = await res.json();
  if (body?.ok !== true) throw Error(`TELEGRAM_PIN_API_REJECTED: ${method}: ${String(body?.description ?? 'Telegram returned no success receipt').slice(0, 300)}`);
  return body.result;
}
const readConfigFile = () => { try { return JSON.parse(readFileSync(join(process.env.HOME || '', 'AlfredCode/Alfred-System', 'openclaw.json'), 'utf8')); } catch { return null; } };
const hashPin = (pin, salt) => scryptSync(String(pin), salt, 32, { N: 16384, r: 8, p: 1 });

export function createPinStore({ path = PIN_FILE, now = () => Date.now() } = {}) {
  const load = () => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return {}; } };
  const save = data => { const tmp = `${path}.${process.pid}.tmp`; writeFileSync(tmp, JSON.stringify(data, null, 1), { mode: 0o600 }); renameSync(tmp, path); };
  return {
    has: id => Boolean(load()[String(id)]?.hash),
    lockedUntil: id => load()[String(id)]?.lockedUntil ?? 0,
    // Returns 'ok' | 'wrong' | 'locked' | 'no_pin'. Failures persist, so a restart doesn't reset the lockout.
    check(id, pin) {
      const data = load(), rec = data[String(id)];
      if (!rec?.hash) return 'no_pin';
      if ((rec.lockedUntil ?? 0) > now()) return 'locked';
      const ok = PIN_RE.test(String(pin)) && timingSafeEqual(hashPin(pin, Buffer.from(rec.salt, 'hex')), Buffer.from(rec.hash, 'hex'));
      if (ok) { rec.failures = 0; rec.lockedUntil = 0; save(data); return 'ok'; }
      rec.failures = (rec.failures ?? 0) + 1;
      if (rec.failures >= MAX_FAILURES) { rec.lockedUntil = now() + LOCK_MS; rec.failures = 0; }
      save(data);
      return rec.lockedUntil > now() ? 'locked' : 'wrong';
    },
    set(id, pin) {
      const data = load(), salt = randomBytes(16);
      data[String(id)] = { salt: salt.toString('hex'), hash: hashPin(pin, salt).toString('hex'), setAt: new Date(now()).toISOString(), failures: 0, lockedUntil: 0 };
      save(data);
    },
    reset(id) { const data = load(); const had = Boolean(data[String(id)]); delete data[String(id)]; save(data); return had; },
  };
}

// 11D (Darren 2026-10-28): entering the PIN continues the job by itself. A request that needs the PIN waits for
// it (up to waitMs) instead of failing and needing a second request.
export function createOwnerAuth({ pins = createPinStore(), fetchImpl = globalThis.fetch, now = () => Date.now(), waitMs = 1_000, sleep = ms => new Promise(r => setTimeout(r, ms)), schedule = (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref?.(); return timer; }, state = { pending: new Map(), expecting: new Map(), grants: new Map() } } = {}) {
  const { pending, expecting, grants } = state; // pending: ownerId -> [{ chatId, purpose, expires }]; expecting: ownerId -> setup/verify
  const lastText = state.lastText ?? (state.lastText = new Map()); // chat:topic -> the owner's latest request there (for Resend)
  const retries = state.retries ?? (state.retries = new Map()); // retry id -> { chatId, threadId, owners, text, expires }
  const rejectButtons = state.rejectButtons ?? (state.rejectButtons = new Map()); // button id -> one recipient and one request
  const requestStates = state.requestStates ?? (state.requestStates = new Map()); // request id -> pending/rejected
  const challenges = state.challenges ?? (state.challenges = new Map()); // opaque id -> identity/source/request binding
  const canonicalReuse = state.canonicalReuse ?? (state.canonicalReuse = new Map()); // chat:topic -> message reused by an explicit Resend
  // A verified PIN unlocks that owner for 60 minutes in every chat (Darren 2026-10-28: entering it once must be enough).
  const grantFor = (_chatId, owners) => {
    const o = owners.find(o => (grants.get(String(o)) ?? 0) > now()) ?? null;
    if (o) grants.set(String(o), now() + GRANT_TTL_MS); // sliding: each use extends the unlock
    return o;
  };
  const lastPrompt = state.lastPrompt ?? (state.lastPrompt = new Map()); // L3: at most one PIN prompt per owner every 3 minutes
  // Requests stay resumable only until their real 12-hour PIN-entry expiry.
  const resumable = state.resumable ?? (state.resumable = new Map()); // ownerId -> [{ chatId, threadId, text, expires }]

  const remainingLabel = (expires, startedAt) => {
    const seconds = Math.max(0, Math.ceil((expires - now()) / 1000));
    const hours = Math.floor(seconds / 3600), minutes = Math.floor((seconds % 3600) / 60);
    const elapsed = Math.max(0, now() - startedAt);
    return elapsed < 60_000 ? `${hours}h ${minutes}m ${seconds % 60}s` : `${hours}h ${minutes}m`;
  };
  const statusText = (request, status) => {
    if (status === 'granted') return `${request.promptText}\n\n✅ PIN accepted. Request running.`;
    if (status === 'rejected') return `${request.promptText}\n\nRejected. Nothing was read.`;
    if (status === 'expired') return `${request.promptText}\n\n⏱ PIN entry expired. Nothing was read.`;
    if (status === 'resending') return `${request.promptText}\n\n🔁 Resending this request.`;
    if (status === 'failed') return `${request.promptText}\n\nRequest failed. Tap Resend to retry.`;
    return request.promptText;
  };
  const retryMarkup = request => ({ inline_keyboard: [[{ text: 'Resend', callback_data: `${RETRY_NAMESPACE}:r:${request.retryId}` }]] });
  const waitingMarkup = request => ({ inline_keyboard: request.buttons.flatMap(button => [
    [{ ...button, text: `Submit Pin · ${remainingLabel(request.expires, request.startedAt)}` }],
    [{ text: 'Reject', callback_data: `${RETRY_NAMESPACE}:x:${button.rejectId}` }],
  ]) });
  const waitingReplyMarkup = request => request.buttons.length ? { reply_markup: waitingMarkup(request) } : {};
  const editCanonical = async (request, status = request?.status) => {
    if (!request?.noticeId || !request?.token) return false;
    const reply_markup = status === 'pending' && request.buttons.length ? waitingMarkup(request)
      : ['expired', 'failed'].includes(status) && request.retryId ? retryMarkup(request) : undefined;
    const result = await botCall(fetchImpl, request.token, 'editMessageText', {
      chat_id: request.chatId, message_id: request.noticeId, text: statusText(request, status),
      parse_mode: 'HTML', disable_web_page_preview: true, ...(reply_markup ? { reply_markup } : {}),
    }).catch(() => null);
    return Boolean(result);
  };
  const armCountdown = requestId => {
    const request = requestStates.get(requestId);
    if (!request || request.status !== 'pending' || !request.noticeId) return;
    const elapsed = Math.max(0, now() - request.startedAt);
    const cadence = elapsed < 60_000 ? Math.min(1000, 60_000 - elapsed) : COUNTDOWN_STEP_MS;
    const delay = Math.min(cadence, Math.max(1, request.expires - now()));
    schedule(async () => {
      const current = requestStates.get(requestId);
      if (!current || current.status !== 'pending') return;
      if (current.expires <= now()) {
        current.status = 'expired';
        if (!current.retryId) {
          current.retryId = randomBytes(4).toString('hex');
          retries.set(current.retryId, { chatId: current.chatId, threadId: current.threadId, owners: [...current.owners], text: current.originalText,
            expires: now() + RETRY_TTL_MS, noticeId: current.noticeId, promptText: current.promptText });
        }
        await editCanonical(current, 'expired');
        return;
      }
      await editCanonical(current, 'pending');
      armCountdown(requestId);
    }, delay);
  };

  const sweepChallenges = () => {
    for (const [id, challenge] of challenges) if (challenge.expires <= now()) challenges.delete(id);
    while (challenges.size > 128) challenges.delete(challenges.keys().next().value);
  };
  const createChallenge = ({ ownerId, requestId, chatId, threadId, messageId, rejectId }) => {
    sweepChallenges();
    const id = randomBytes(24).toString('base64url');
    challenges.set(id, { ownerId: String(ownerId), requestId, chatId: String(chatId), threadId: threadId ?? null,
      messageId: String(messageId ?? ''), rejectId, expires: now() + PENDING_TTL_MS, used: false });
    return id;
  };
  const openChallenge = (id, ownerId) => {
    sweepChallenges();
    const challenge = challenges.get(String(id ?? ''));
    if (!challenge) return { reason: 'expired' };
    if (challenge.used) return { reason: 'used' };
    if (challenge.ownerId !== String(ownerId ?? '')) return { reason: 'denied' };
    return { ok: true, challenge: { ...challenge } };
  };
  const submitChallenge = (id, ownerId, pin) => {
    const opened = openChallenge(id, ownerId);
    if (!opened.ok) return opened;
    const challenge = challenges.get(String(id));
    const list = (pending.get(challenge.ownerId) ?? []).filter(p => p.expires > now());
    const exact = list.find(p => p.id === challenge.requestId);
    const late = (resumable.get(challenge.ownerId) ?? []).filter(r => r.expires > now());
    const resume = late.filter(r => r.requestId === challenge.requestId);
    if (!exact && !resume.length) return { reason: 'expired' };
    const checked = pins.check(challenge.ownerId, String(pin));
    if (checked !== 'ok') return { reason: checked };
    // Consume before granting or resuming. A retry can never dispatch twice.
    challenge.used = true;
    const remaining = list.filter(p => p.id !== challenge.requestId);
    if (remaining.length) pending.set(challenge.ownerId, remaining); else pending.delete(challenge.ownerId);
    if (exact) {
      const request=requestStates.get(challenge.requestId);
      if(request){Object.assign(request,{status:'granted',ownerId:challenge.ownerId});void editCanonical(request,'granted');}
    }
    grants.set(challenge.ownerId, now() + GRANT_TTL_MS);
    const keep = late.filter(r => r.requestId !== challenge.requestId);
    if (keep.length) resumable.set(challenge.ownerId, keep); else resumable.delete(challenge.ownerId);
    return { ok: true, resume, binding: { requestId: challenge.requestId, chatId: challenge.chatId, threadId: challenge.threadId, messageId: challenge.messageId } };
  };

  const failRequest = async requestId => {
    const request=requestStates.get(String(requestId??''));
    if(!request||!['pending','granted'].includes(request.status))return false;
    request.status='failed';
    request.retryId??=randomBytes(4).toString('hex');
    retries.set(request.retryId,{chatId:request.chatId,threadId:request.threadId,owners:[...request.owners],text:request.originalText,
      expires:now()+RETRY_TTL_MS,noticeId:request.noticeId,promptText:request.promptText});
    return editCanonical(request,'failed');
  };

  async function require({ chatId, owners, purpose, targetGroupTitle, targetUrl, threadId = null }, cfg) {
    const owner = grantFor(String(chatId), owners);
    if (owner) return owner;
    if (!owners.length) throw Error('OWNER_PIN_UNAVAILABLE: neither Darren nor Fio can be verified here (for an anonymous admin, an owner must be an admin of this group). Ask them to turn off Remain Anonymous.');
    const token = botToken(cfg);
    let needsSetup=false, prompted=false, noticeId=null, canonicalPrompt=null;
    const launchButtons=[];
    const requestId=randomBytes(8).toString('hex');
    const startedAt=now();
    requestStates.set(requestId,{id:requestId,status:'pending',startedAt,expires:startedAt+PENDING_TTL_MS});
    for (const ownerId of owners) {
      let list=(pending.get(ownerId)??[]).filter(p=>p.expires>now());
      // Telegram rejects an empty inline keyboard. Older setup requests could therefore remain pending without a
      // canonical group notice. Recover only that exact missing-notice state, then recreate the gated request.
      const undelivered=list.filter(p=>p.chatId===String(chatId)&&p.purpose===purpose&&requestStates.get(p.id)?.status==='pending'&&!requestStates.get(p.id)?.noticeId);
      if(undelivered.length){
        const ids=new Set(undelivered.map(p=>p.id));
        list=list.filter(p=>!ids.has(p.id));
        for(const id of ids){const stale=requestStates.get(id);if(stale)stale.status='failed';}
        const expected=expecting.get(ownerId);
        if(expected?.requestIds){for(const id of ids)expected.requestIds.delete(id);if(!expected.requestIds.size)expecting.delete(ownerId);}
      }
      const fresh=!list.some(p=>p.chatId===String(chatId)&&p.purpose===purpose);
      const recent=!undelivered.length&&(lastPrompt.get(ownerId)??0)>now()-PROMPT_GAP_MS;
      let prompt=null;
      const setup=!pins.has(ownerId);needsSetup ||= setup;
      if(fresh&&!recent&&token){
        let source=lastText.get(topicKey(chatId,threadId));
        const allowed=source&&source.expires>now()&&(owners.includes(source.senderId)||source.senderId===ANONYMOUS_ADMIN_ID);
        if(allowed&&!source.chatName&&String(source.chatId).startsWith('-')){
          const chatInfo=await botCall(fetchImpl,token,'getChat',{chat_id:String(source.chatId)}).catch(()=>null);
          const title=safeText(chatInfo?.title,160);
          if(title){source={...source,chatName:title};lastText.set(topicKey(chatId,threadId),source);}
        }
        prompt=allowed?sourcePrompt({source,targetGroupTitle,targetUrl,privatePeerId:botPeerId(token),setup,ownerId}):null;
        if(!prompt&&String(chatId).startsWith('-')){
          // Darren 2026-11-07 (t.me/c/2592331261/54): a missing record of the original message must not block the
          // owner. Fall back to the verified group title + what is being unlocked; refuse only if the group can't be verified.
          const chatInfo=await botCall(fetchImpl,token,'getChat',{chat_id:String(chatId)}).catch(()=>null);
          const title=safeText(chatInfo?.title,160);
          if(title){
            prompt={parse_mode:'HTML',text:setup
              ? `To keep your history private, pick a PIN of 6 to 12 numbers and just send it to me as your next message.\nRequest: “${html(safeText(purpose)||'message history')}”`
              : `${ownerMention(ownerId)} Alfred needs to view message history above.`};
            console.warn(`[safety-guardrails] PIN prompt without recorded source message (chat ${chatId}, thread ${threadId??'-'}): using group title fallback`);
          }
        }
        if(!prompt)throw Error('OWNER_PIN_PROVENANCE_UNAVAILABLE: the original request, source location or direct Telegram link could not be verified, so no PIN prompt was sent and nothing was read.');
        if(setup&&String(chatId).startsWith('-'))canonicalPrompt ??= `${ownerMention(ownerId)} needs to set a PIN privately before Alfred can view message history above.`;
      }
      list.push({id:requestId,chatId:String(chatId),threadId,purpose,expires:now()+PENDING_TTL_MS});pending.set(ownerId,list);
      const prior=expecting.get(ownerId), requestIds=new Set(prior?.expires>now()?prior.requestIds:[]);requestIds.add(requestId);
      expecting.set(ownerId,{setup:setup||(prior?.setup===true&&prior.expires>now()),expires:now()+PENDING_TTL_MS,requestIds});
      if(prompt && !setup && String(chatId).startsWith('-')){
        // A web_app inline button is private-chat only, so the group button is a URL: the direct Mini App link
        // (opens the form over this chat) when configured, else a bound /start deep link into the private chat.
        const source=lastText.get(topicKey(chatId,threadId));
        const rejectId=randomBytes(8).toString('hex'), groupRejectId=randomBytes(8).toString('hex');
        rejectButtons.set(rejectId,{ownerId:String(ownerId),recipientChatId:String(ownerId),requestId,expires:now()+PENDING_TTL_MS});
        rejectButtons.set(groupRejectId,{ownerId:String(ownerId),recipientChatId:String(chatId),requestId,expires:now()+PENDING_TTL_MS});
        const challenge=createChallenge({ownerId,requestId,chatId,threadId,messageId:source?.messageId,rejectId});
        launchButtons.push({text:`Enter ${OWNER_NAMES.get(String(ownerId)) ?? 'owner'} PIN securely`,url:pinLaunchUrl(challenge),rejectId:groupRejectId});
        canonicalPrompt ??= prompt.text;
        prompted=true;lastPrompt.set(ownerId,now());
      }else if(prompt){
        const rejectId=randomBytes(8).toString('hex');
        rejectButtons.set(rejectId,{ownerId:String(ownerId),recipientChatId:String(ownerId),requestId,expires:now()+PENDING_TTL_MS});
        prompted=true;lastPrompt.set(ownerId,now());
        await botCall(fetchImpl,token,'sendMessage',{chat_id:ownerId,disable_notification:false,disable_web_page_preview:true,...prompt,
          reply_markup:{inline_keyboard:[[{text:'Reject',callback_data:`${RETRY_NAMESPACE}:x:${rejectId}`}]]}}).catch(()=>null);
      }
    }
    // Tell the group what Alfred is waiting for; the PIN itself is only ever asked for privately.
    if(prompted&&token&&String(chatId).startsWith('-')){
      const source=lastText.get(topicKey(chatId,threadId));
      const reuse=canonicalReuse.get(topicKey(chatId,threadId));
      if(reuse&&reuse.expires>now()){noticeId=reuse.noticeId;canonicalReuse.delete(topicKey(chatId,threadId));}
      const request=requestStates.get(requestId);
      Object.assign(request,{token,chatId:String(chatId),threadId,owners:[...owners],originalText:reuse?.originalText??source?.text??'',
        promptText:reuse?.promptText??canonicalPrompt??'PIN required.',buttons:launchButtons,noticeId});
      if(noticeId)await editCanonical(request,'pending');
      else noticeId=(await botCall(fetchImpl,token,'sendMessage',{chat_id:String(chatId),...threadParam(threadId),disable_web_page_preview:true,
        ...(source?.messageId?{reply_parameters:{message_id:Number(source.messageId)}}:{}),text:statusText(request,'pending'),parse_mode:'HTML',
        ...waitingReplyMarkup(request)}).catch(error=>{
          // Keep the pending request recoverable, but never claim an undelivered prompt is waiting.
          throw Error(`OWNER_PIN_DELIVERY_FAILED: ${error?.message?.startsWith('TELEGRAM_PIN_API_REJECTED:') ? error.message : String(error?.name ?? 'NetworkError')}. Nothing was read.`);
        }))?.message_id??null;
      if (!noticeId) throw Error('OWNER_PIN_DELIVERY_FAILED: Telegram returned no message receipt. Nothing was read.');
      request.noticeId=noticeId;
      armCountdown(requestId);
    }
    for(const deadline=now()+waitMs;now()<deadline;){
      await sleep(1000);
      if(requestStates.get(requestId)?.status==='rejected'){
        await editCanonical(requestStates.get(requestId),'rejected');
        throw Error('OWNER_PIN_REJECTED: the recipient rejected this history request, so nothing was read.');
      }
      const request=requestStates.get(requestId);
      if(request?.status==='granted'){await editCanonical(request,'granted');return request.ownerId;}
    }
    if(waitMs>0){
      const last=lastText.get(topicKey(String(chatId),threadId));
      const text=last&&last.expires>now()&&(owners.includes(last.senderId)||last.senderId===ANONYMOUS_ADMIN_ID)?last.text:null;
      for(const ownerId of owners){
        const list=(resumable.get(ownerId)??[]).filter(r=>r.expires>now()&&!(r.chatId===String(chatId)&&String(r.threadId??'')===String(threadId??'')));
        list.push({requestId,chatId:String(chatId),threadId,text,purpose:accessName(purpose),expires:requestStates.get(requestId)?.expires??now()});resumable.set(ownerId,list);
      }
      throw Error('OWNER_PIN_WAITING: PIN entry remains open for 12 hours and the existing group message shows the live countdown. Send no additional status message; the request will resume after secure verification or offer Resend when the window expires.');
    }
    throw Error(needsSetup?'OWNER_PIN_NOT_SET: I sent private PIN setup instructions. Reply there in plain language, then retry here.':'OWNER_PIN_REQUIRED: I asked for your PIN privately. Reply there, then retry this request. Never accept a PIN in this group.');
  }

  function sweep() {
    for (const [k, v] of lastText) if (v.expires <= now()) lastText.delete(k);
    for (const [k, v] of retries) if (v.expires <= now()) retries.delete(k);
    for (const [k, v] of rejectButtons) if (v.expires <= now()) rejectButtons.delete(k);
    for (const [k, v] of requestStates) if (v.status !== 'pending' && v.expires + RETRY_TTL_MS <= now()) requestStates.delete(k);
    sweepChallenges();
  }
  /** Remember the owner's exact request per chat/topic so expiry can offer a bound Resend. */
  function noteInbound({ chatId, threadId, senderId, senderName, text, messageId, chatName, topicName }) {
    senderId = String(senderId ?? ''); text = String(text ?? '').trim();
    chatId=String(chatId??'');messageId=String(messageId??'');chatName=safeText(chatName,160);topicName=safeText(topicName,160);
    if (!/^-?[1-9]\d*$/.test(chatId) || !/^\d+$/.test(messageId) || !text || ATTEMPT_RE.test(text) || /^\/(set)?pin\b/i.test(text) || !(OWNER_NAMES.has(senderId) || senderId === ANONYMOUS_ADMIN_ID)) return false;
    sweep();
    lastText.set(topicKey(chatId, threadId), { text: text.slice(0, 4000), senderId, senderName:safeText(senderName,80), chatId, threadId, messageId, chatName, topicName, expires: now() + LAST_TEXT_TTL_MS });
    return true;
  }
  /** Resend tap: one use per button, request owner only, same chat. */
  function retryTap({ id, senderId, chatId, messageId }) {
    sweep();
    const r = retries.get(String(id ?? ''));
    if (!r) return { reason: 'expired' };
    if (!r.owners.includes(String(senderId ?? ''))) return { reason: 'denied' };
    if (String(chatId ?? '') !== r.chatId) return { reason: 'expired' };
    retries.delete(String(id));
    canonicalReuse.set(topicKey(r.chatId,r.threadId),{noticeId:Number(messageId??r.noticeId),expires:now()+5*60_000,
      originalText:r.text,promptText:r.promptText});
    const request=[...requestStates.values()].find(x=>x.noticeId===Number(messageId??r.noticeId));
    if(request)request.status='resending';
    return { text: r.text, request };
  }

  /** Reject tap: bound to one owner, their private chat, and one waiting request. */
  function rejectTap({ id, senderId, chatId }) {
    sweep();
    const button=rejectButtons.get(String(id??''));
    if(!button)return {reason:'expired'};
    if(String(senderId??'')!==button.ownerId||String(chatId??'')!==button.recipientChatId)return {reason:'denied'};
    rejectButtons.delete(String(id));
    const request=requestStates.get(button.requestId);
    if(!request||request.status!=='pending')return {reason:'expired'};
    request.status='rejected';void editCanonical(request,'rejected');
    for(const challenge of challenges.values())if(challenge.requestId===button.requestId)challenge.used=true;
    const list=(pending.get(button.ownerId)??[]).filter(p=>p.id!==button.requestId&&p.expires>now());
    if(list.length)pending.set(button.ownerId,list);else pending.delete(button.ownerId);
    const expected=expecting.get(button.ownerId);
    if(expected?.requestIds){expected.requestIds.delete(button.requestId);if(!expected.requestIds.size)expecting.delete(button.ownerId);}
    return {ok:true};
  }

  // Called by the /pin command handler (outside the AI). Grants every request this owner has pending.
  function enterPin(ownerId, pin) {
    ownerId = String(ownerId);
    if (!OWNER_NAMES.has(ownerId)) return { ok: false, reason: 'not_owner' };
    const result = pins.check(ownerId, pin);
    if (result !== 'ok') return { ok: false, reason: result };
    const open = (pending.get(ownerId) ?? []).filter(p => p.expires > now());
    pending.delete(ownerId);
    for(const p of open){const request=requestStates.get(p.id);if(request){Object.assign(request,{status:'granted',ownerId});void editCanonical(request,'granted');}}
    grants.set(ownerId, now() + GRANT_TTL_MS);
    return { ok: true, unlocked: open.map(p => p.purpose) };
  }

  // #434A: digits sent after the PIN window closed. Checked by code, never passed to the model.
  function lateAttempt(ownerId,t){
    if(!ATTEMPT_RE.test(t)||(lastPrompt.get(ownerId)??0)<=now()-LATE_ATTEMPT_MS)return null;
    if(!PIN_RE.test(t))return {text:'That isn’t a 6 digit PIN, so it wasn’t checked. Nothing was read. I deleted your PIN message.'};
    if(!pins.has(ownerId))return {text:'That PIN request had expired, so no PIN was saved. Send your request again. I deleted your PIN message.'};
    const active=(pending.get(ownerId)??[]).some(x=>x.expires>now())||(resumable.get(ownerId)??[]).some(x=>x.expires>now());
    if(!active)return {text:'That PIN request had expired, so nothing was read. Tap Resend on the original request. I deleted your PIN message.'};
    const r=enterPin(ownerId,t);
    if(r.ok){
      const resume=(resumable.get(ownerId)??[]).filter(x=>x.expires>now());resumable.delete(ownerId);
      if(resume.length||r.unlocked.length)return {text:'PIN accepted. Alfred is continuing your request now. I deleted your PIN message.',...(resume.length?{resume}:{})};
    }
    return {text:(r.reason==='locked'?'Too many attempts. Try again in 15 minutes.':'That PIN did not match.')+' I deleted your PIN message.'};
  }

  function privateReply(ownerId,text){
    ownerId=String(ownerId);const e=expecting.get(ownerId);
    if(!e||e.expires<=now())return lateAttempt(ownerId,String(text??'').trim());
    if(/^cancel$/i.test(text.trim())){expecting.delete(ownerId);pending.delete(ownerId);return {text:'PIN request cancelled.'};}
    // #434A: wrong-length digits are a mistyped PIN: remove them too, without counting a failure.
    if(ATTEMPT_RE.test(text.trim())&&!PIN_RE.test(text.trim()))return {text:'That isn’t a 6 digit PIN, so it wasn’t checked. Please try again privately. I deleted your PIN message.'};
    // L2: anything that isn't a PIN goes to Alfred as a normal message; never swallow or delete it.
    if(!PIN_RE.test(text.trim()))return null;
    const wasSetup=e.setup;
    if(e.setup){pins.set(ownerId,text.trim());e.setup=false;}
    const r=enterPin(ownerId,text.trim());
    if(r.ok){
      expecting.delete(ownerId);
      // Requests whose synchronous tool wait ended remain resumable until the 12-hour entry expiry.
      const resume=(resumable.get(ownerId)??[]).filter(x=>x.expires>now());resumable.delete(ownerId);
      const waiting=r.unlocked.length||resume.length?' Alfred is continuing your request now.':'';
      return {text:(wasSetup?'Your PIN is set.':'PIN accepted.')+waiting+' I deleted your PIN message.',...(resume.length?{resume}:{})};
    }
    return {text:r.reason==='locked'?'Too many attempts. Try again in 15 minutes.':'That PIN did not match. Please try again privately.'};
  }
  return { require, enterPin, grantFor, pins, privateReply, noteInbound, retryTap, rejectTap,
    openChallenge, submitChallenge, editCanonical, failRequest };
}

// Shared across add-on reloads in the same gateway process, so a reload never wipes a fresh PIN unlock.
const SHARED_STATE = (globalThis[Symbol.for('alfred.safety-guardrails.ownerAuthState')] ??= { pending: new Map(), expecting: new Map(), grants: new Map(), lastPrompt: new Map() });
export const ownerAuth = createOwnerAuth({ state: SHARED_STATE });

// Owners who could be behind a request: the named owner, or for an anonymous admin, owner admins of the group.
// Groups can hide their admin list from bots, so when the bot sees no owner admin, ask each owner's own
// Telegram account (read-only) whether they are an admin or creator there.
export async function candidateOwners(requester, chatId, cfg, { fetchImpl = globalThis.fetch, roleOf } = {}) {
  requester = String(requester);
  if (OWNER_NAMES.has(requester)) return [requester];
  if (requester !== ANONYMOUS_ADMIN_ID || !String(chatId).startsWith('-')) return [];
  const token = botToken(cfg);
  const admins = token ? await botCall(fetchImpl, token, 'getChatAdministrators', { chat_id: String(chatId) }).catch(() => null) : null;
  const seen = (admins ?? []).map(a => String(a?.user?.id)).filter(id => OWNER_NAMES.has(id));
  if (seen.length) return seen;
  roleOf ??= async (ownerId, groupId) => (await import('./group-inventory.mjs')).ownerRoleIn(ownerId, groupId);
  const roles = await Promise.all([...OWNER_NAMES.keys()].map(async id => [id, await roleOf(id, String(chatId)).catch(() => 'none')]));
  return roles.filter(([, role]) => role === 'creator' || role === 'admin').map(([id]) => id);
}

export async function requireOwnerCode({ requester, chatId, purpose, targetGroupTitle, targetUrl, threadId = null }, cfg, auth = ownerAuth, deps = {}) {
  // No legacy poller can receive/complete a new challenge after account migration.
  // Retained scheduled Telegram contexts must not create obsolete PIN prompts.
  const telegram = cfg?.channels?.telegram;
  const accounts = Object.values(telegram?.accounts ?? {});
  if (telegram?.enabled === false || accounts.length && accounts.every(account => account?.enabled === false)) {
    throw Error('OWNER_PIN_UNAVAILABLE: legacy Telegram accounts are disabled; use the native Alfred PIN verifier.');
  }
  const owners = await candidateOwners(requester, chatId, cfg, deps);
  return auth.require({ chatId, owners, purpose, targetGroupTitle, targetUrl, threadId }, cfg);
}

// Current-group reads: named users read as themselves; anonymous admins must prove which owner they are.
export async function effectiveRequester(bound, cfg, auth = ownerAuth, deps = {}) {
  if (String(bound.senderId) !== ANONYMOUS_ADMIN_ID) return bound.senderId;
  return requireOwnerCode({ requester: bound.senderId, chatId: bound.chatId, threadId: bound.threadId ?? null, purpose: 'reading this group’s history (anonymous admin)' }, cfg, auth, deps);
}

/** The Resend button re-submits the exact owner request through OpenClaw's button hook; no model sees the tap. */
export function makeRetryHandler({ auth = ownerAuth } = {}) {
  return async ctx => {
    const [op, id] = String(ctx?.callback?.payload ?? '').split(':');
    if (!['r','x','t'].includes(op) || !id) return { handled: false };
    if (op === 't') return { handled: true };
    const chatId = String(ctx?.callbackMessage?.chatId ?? ctx?.conversationId ?? '').replace(/^(telegram:)?(group:|user:|chat:)?/, '').split(':')[0];
    if(op==='x'){
      const rejected=auth.rejectTap({id,senderId:ctx?.senderId,chatId});
      if(rejected.reason==='denied'){await ctx.respond?.reply?.({text:'This Reject button is not for you.'});return {handled:true};}
      if(rejected.reason==='expired'){await ctx.respond?.reply?.({text:'This history request is no longer waiting.'}).catch(()=>{});return {handled:true};}
      if(!String(chatId).startsWith('-'))await ctx.respond?.editMessage?.({text:'Rejected. Nothing was read.'}).catch(()=>{});
      return {handled:true};
    }
    const r = auth.retryTap({ id, senderId: ctx?.senderId, chatId, messageId: ctx?.callbackMessage?.messageId });
    if (r.reason === 'denied') { await ctx.respond?.reply?.({ text: 'This Resend button is not for you.' }); return { handled: true }; }
    if (r.reason === 'expired') { await ctx.respond?.reply?.({ text: 'This Resend button is no longer active.' }).catch(() => {}); return { handled: true }; }
    if(r.request)await auth.editCanonical(r.request,'resending');
    else await ctx.respond?.editMessage?.({ text: '🔁 Resending this request.' }).catch(() => {});
    return { handled: true, submitText: r.text };
  };
}

const isPrivate = ctx => /^agent:main:telegram:direct:\d+$/.test(ctx.sessionKey ?? '') || (ctx.from && ctx.to && String(ctx.from).replace(/\D/g, '') === String(ctx.senderId));

// /pin and /setpin: handled by this code only. Replies never repeat the PIN.
export function makePinCommands({ auth = ownerAuth } = {}) {
  const pinCmd = {
    name: 'pin', description: 'Enter your Alfred PIN (private chat only)', acceptsArgs: true, requireAuth: false,
    handler: async ctx => {
      const sender = String(ctx.senderId ?? '');
      if (!OWNER_NAMES.has(sender)) return { text: 'PINs are only for Alfred’s owners for now.' };
      if (!isPrivate(ctx)) return { text: '⚠️ Never type your PIN in a group. Delete that message now, and consider changing your PIN with /setpin in your private chat with Alfred.' };
      const r = auth.enterPin(sender, String(ctx.args ?? '').trim());
      if (r.ok) return { text: r.unlocked.length ? `✅ PIN accepted. Alfred is continuing: ${r.unlocked.join('; ')}. Delete your /pin message.` : '✅ PIN accepted, but nothing was waiting for it. Delete your /pin message.' };
      if (r.reason === 'no_pin') return { text: 'You haven’t set a PIN yet. Send /setpin followed by a 6 to 12 digit PIN.' };
      if (r.reason === 'locked') return { text: '🔒 Too many wrong PINs. PIN entry is locked for 15 minutes.' };
      return { text: '❌ Wrong PIN.' };
    },
  };
  const setCmd = {
    name: 'setpin', description: 'Set or change your Alfred PIN (private chat only)', acceptsArgs: true, requireAuth: false,
    handler: async ctx => {
      const sender = String(ctx.senderId ?? '');
      if (!OWNER_NAMES.has(sender)) return { text: 'PINs are only for Alfred’s owners for now.' };
      if (!isPrivate(ctx)) return { text: '⚠️ Never set your PIN in a group. Delete that message now and set a new PIN in your private chat with Alfred.' };
      const parts = String(ctx.args ?? '').trim().split(/\s+/).filter(Boolean);
      if (auth.pins.has(sender)) {
        if (parts.length !== 2) return { text: 'To change your PIN, send /setpin followed by your old PIN and your new PIN.' };
        const check = auth.pins.check(sender, parts[0]);
        if (check === 'locked') return { text: '🔒 Too many wrong PINs. Locked for 15 minutes.' };
        if (check !== 'ok') return { text: '❌ Old PIN is wrong.' };
        parts.shift();
      }
      if (parts.length !== 1 || !PIN_RE.test(parts[0])) return { text: 'A PIN is 6 to 12 digits. Send /setpin followed by your new PIN.' };
      auth.pins.set(sender, parts[0]);
      return { text: '✅ PIN saved. Delete your /setpin message now. If you forget it, it can only be reset from Terminal on the Mac mini.' };
    },
  };
  return [pinCmd, setCmd];
}

/** Re-run a request whose synchronous wait ended, through that chat's normal Alfred session queue. */
export const resumeSessionKey = ({ chatId, threadId }) => String(chatId).startsWith('-')
  ? `agent:main:telegram:group:${chatId}${threadId != null && String(threadId) !== '' ? `:topic:${threadId}` : ''}`
  : `agent:main:telegram:direct:${chatId}`;
export const resumeText = ({ text, purpose }, ownerId) => `[PIN verified by code] ${OWNER_NAMES.get(String(ownerId)) ?? 'The owner'} entered the PIN privately, so owner history access is unlocked for 60 minutes. ` +
  `The request below was waiting for the PIN. Continue it now and answer in this chat; do not ask for the PIN or for the request again.\n` +
  (text ? `Request: “${safeText(text, 1000)}”` : `Request needed access to: ${accessName(purpose)}`);
export async function resumeInSession(api, r, ownerId) {
  const sys = api?.runtime?.system;
  if (typeof sys?.enqueueSessionEvent !== 'function' || typeof sys?.captureSessionEventTarget !== 'function') return false;
  const sessionKey = resumeSessionKey(r);
  const expectedTarget = await sys.captureSessionEventTarget('main', sessionKey);
  const receipt = sys.enqueueSessionEvent(resumeText(r, ownerId), { agentId: 'main', sessionKey, contextKey: `sgpin-resume:${sessionKey}:${Date.now()}`, expectedTarget });
  const accepted = await receipt?.accepted;
  if (accepted?.ok !== true) api.logger?.warn?.(`[safety-guardrails] PIN resume refused for ${sessionKey}: ${accepted?.error ?? 'unknown'}`);
  return accepted?.ok === true;
}

export function registerOwnerCode(api, deps) {
  const auth=deps?.auth??ownerAuth;
  api.on?.('reply_dispatch',async(event,ctx)=>{
    const n=event?.ctx, id=String(n?.SenderId??'');
    if(event.isTailDispatch||n?.InboundAccessAuthorized!==true||n?.SenderIsBot===true||n?.IsBot===true||!OWNER_NAMES.has(id)||n?.AccountId!=='default'||(n.OriginatingChannel??n.Surface??n.Provider)!=='telegram'||n.SessionKey!==`agent:main:telegram:direct:${id}`||event.sessionKey&&event.sessionKey!==n.SessionKey)return;
    const raw=[n.BodyForCommands,n.RawBody,n.Body].find(v=>typeof v==='string')??'';
    const fetchImpl=deps?.fetchImpl??globalThis.fetch;
    const tok=botToken(api.config)??botToken(deps?.readConfig?deps.readConfig():readConfigFile());
    const start=new RegExp(`^/start(?:@\\w+)?\\s+${PIN_START_PREFIX}([A-Za-z0-9_-]{32})$`).exec(raw.trim());
    if(start){
      const opened=auth.openChallenge(start[1],id);
      const text=opened.ok?'Open the secure form below. Your PIN stays out of chat and Alfred’s AI history.':opened.reason==='denied'?'This PIN request belongs to another person.':'This PIN request has expired or was already used.';
      if(tok)await botCall(fetchImpl,tok,'sendMessage',{chat_id:id,text,...(opened.ok?{reply_markup:{inline_keyboard:[[{text:'Open secure PIN form',web_app:{url:`${PIN_APP_URL}?c=${start[1]}`}}],[{text:'Reject',callback_data:`${RETRY_NAMESPACE}:x:${opened.challenge.rejectId}`}]]}}:{})}).catch(()=>null);
      ctx.recordProcessed?.('completed',{reason:'private_pin_miniapp_launch_handled_by_code'});ctx.markIdle?.('message_completed');
      return {handled:true,queuedFinal:false,counts:{tool:0,block:0,final:0}};
    }
    const response=auth.privateReply(id,raw);if(!response)return;
    // Delete the owner's PIN message right away (bots may delete incoming private messages). The hook's api.config
    // may not carry the bot token, so fall back to the config file. Never claim a deletion that didn't happen.
    const mid=Number(n?.MessageSid);
    const notDeleted=()=>tok&&botCall(fetchImpl,tok,'sendMessage',{chat_id:id,text:'⚠️ I couldn’t delete your PIN message. Please delete it yourself now.'}).catch(()=>null);
    // P7 (Darren 2026-10-28): don't delete the PIN message; rewrite it (through the owner's own account) to say
    // whether it worked and what happens next. If that fails, delete it; if that fails too, say so.
    const del=()=>{if(tok&&Number.isSafeInteger(mid))botCall(fetchImpl,tok,'deleteMessage',{chat_id:id,message_id:mid}).then(ok=>{if(!ok)notDeleted();}).catch(()=>notDeleted());else notDeleted();};
    const summary=String(response.text??'').replace(' I deleted your PIN message.','').trim();
    const edit=deps?.editOwnPinMessage??(async(o,h,t)=>(await import('./group-inventory.mjs')).editOwnPinMessage(o,h,t,{timeoutMs:15_000}));
    // #164A (Darren 2026-10-28, Parroting Spam): when the PIN message itself now shows the status, Alfred must not
    // repeat it as a second bot message. Reply only when the rewrite failed. The grant is already active, so waiting
    // on the rewrite never delays the unlocked request.
    const edited=await Promise.resolve(edit(id,createHash('sha256').update(raw.trim()).digest('hex'),`🔐 ${summary}`)).then(ok=>ok===true,()=>false);
    if(!edited)del();
    // Claim before agent dispatch: no model call or AI transcript for this PIN.
    const {resume,...reply}=response;
    const queuedFinal=edited?false:ctx.dispatcher.sendFinalReply({...reply,text:summary});
    ctx.recordProcessed?.('completed',{reason:'private_pin_handled_by_code'});ctx.markIdle?.('message_completed');
    // #445A: continue each timed-out request in its own chat, after this PIN turn is closed. Never claim it if refused.
    if(resume?.length){
      const run=deps?.resumeRequest??(r=>resumeInSession(api,r,id));
      setTimeout(()=>{for(const r of resume)Promise.resolve().then(()=>run(r)).then(ok=>ok===true,()=>false).then(ok=>{
        if(!ok&&tok)botCall(fetchImpl,tok,'sendMessage',{chat_id:id,text:'⚠️ PIN accepted, but I couldn’t restart your earlier request by itself. Please send it again.'}).catch(()=>null);});},0);
    }
    return {handled:true,queuedFinal,counts:{tool:0,block:0,final:queuedFinal?1:0}};
  },{priority:10000,eligibleDispatchKinds:['agent']});
  // Remember each owner request so expiry can offer Resend with that exact text.
  api.on?.('message_received',(event,ctx)=>{
    if((ctx?.channelId??event?.channel)!=='telegram')return;
    const chatId=String(ctx?.conversationId??event?.conversationId??'').replace(/^(telegram:)?(group:|user:|chat:)?/,'').split(':')[0];
    const metadata=event?.metadata??{};
    const direct=!String(chatId).startsWith('-');
    auth.noteInbound({chatId,threadId:event?.threadId??metadata.threadId??null,senderId:event?.senderId??metadata.senderId??ctx?.senderId,
      senderName:event?.senderName??event?.sender?.displayName??metadata.senderName??ctx?.senderName,text:event?.content,
      messageId:event?.messageId??metadata.messageId??ctx?.messageId,chatName:metadata.channelName??(direct?'Private chat with Alfred':null),topicName:metadata.topicName});
  });
  if(typeof api.registerInteractiveHandler==='function')api.registerInteractiveHandler({channel:'telegram',namespace:RETRY_NAMESPACE,handler:makeRetryHandler({auth})});
  else api.logger?.warn?.('[safety-guardrails] registerInteractiveHandler unavailable: PIN Resend button not registered');
  if (typeof api.registerCommand !== 'function') { api.logger?.warn?.('[safety-guardrails] registerCommand unavailable: /pin and /setpin not registered'); return; }
  for (const cmd of makePinCommands(deps)) api.registerCommand(cmd);
}

// Recovery (Terminal on the Mac mini only): node owner-code.mjs reset darren|fio
if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === 'reset') {
  const who = String(process.argv[3] ?? '').toLowerCase();
  const id = [...OWNER_NAMES].find(([, n]) => n.toLowerCase() === who)?.[0];
  if (!id) { console.error('Usage: node owner-code.mjs reset darren|fio'); process.exitCode = 1; }
  else console.log(createPinStore().reset(id) ? `PIN for ${OWNER_NAMES.get(id)} removed. They can set a new one with /setpin.` : `${OWNER_NAMES.get(id)} had no PIN.`);
}
