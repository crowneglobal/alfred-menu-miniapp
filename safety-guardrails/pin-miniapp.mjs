import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { botToken, resumeInSession } from './owner-code.mjs';

const MAX_BODY = 2048;
const MAX_INIT_DATA = 16384;
const INIT_DATA_MAX_AGE_S = 600;
const APP_PATH = '/api/pin/app';
const SUBMIT_PATH = '/api/pin/submit';
const CHALLENGE_RE = /^[A-Za-z0-9_-]{32}$/;
const PIN_RE = /^\d{6,12}$/;

export const APP_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover">
<meta name="referrer" content="no-referrer"><title>Secure PIN</title><script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>
*{box-sizing:border-box}html,body{margin:0;width:100%;min-height:100%;overflow-x:hidden;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif;background:var(--tg-theme-bg-color,#eef4e8);color:var(--tg-theme-text-color,#1a0e00)}
body{display:grid;grid-template-columns:minmax(0,1fr);place-items:center;min-height:100vh;padding:max(24px,env(safe-area-inset-top)) 24px max(24px,env(safe-area-inset-bottom))}.card{width:100%;max-width:min(390px,calc(100vw - 48px));min-width:0;padding:28px 24px;border:1px solid color-mix(in srgb,var(--tg-theme-text-color,#1a0e00) 12%,transparent);border-radius:24px;background:var(--tg-theme-secondary-bg-color,#f5f2ea);box-shadow:0 18px 50px rgba(26,14,0,.09);overflow-wrap:anywhere}
.lock{display:grid;place-items:center;width:48px;height:48px;border-radius:16px;background:#2a2a25;color:#c5d4a8;font-size:25px}h1{margin:18px 0 7px;font-size:25px;letter-spacing:-.7px}p{margin:0 0 22px;color:var(--tg-theme-hint-color,#6b6259);font-size:14px;line-height:1.45}.field{display:block;font-size:12px;font-weight:700;margin-bottom:8px}input{display:block;width:100%;min-width:0;height:56px;padding:0 16px;border:1.5px solid rgba(42,42,37,.2);border-radius:15px;background:var(--tg-theme-bg-color,#fff);color:inherit;font:700 24px/1 monospace;letter-spacing:7px;text-align:center;outline:0}input:focus{border-color:#6e9e5e;box-shadow:0 0 0 3px rgba(110,158,94,.15)}button{display:block;width:100%;min-width:0;height:52px;margin-top:14px;border:0;border-radius:15px;background:#2a2a25;color:#c5d4a8;font:700 15px/1 inherit;cursor:pointer}button:disabled{opacity:.5}.status{min-height:21px;margin-top:13px;text-align:center;font-size:13px;font-weight:650}.status.error{color:#b85248}.status.ok{color:#527747}.note{margin:15px 0 0;text-align:center;font-size:11px;color:var(--tg-theme-hint-color,#6b6259)}
</style></head><body><main class="card"><div class="lock" aria-hidden="true">⌁</div><h1>Private PIN check</h1><p>Your PIN is sent only to Alfred's verifier over HTTPS. It is never posted as a chat message or shown to the AI.</p>
<form id="form" novalidate><label class="field" for="pin">6 to 12 digit PIN</label><input id="pin" name="pin" type="password" inputmode="numeric" pattern="[0-9]{6,12}" minlength="6" maxlength="12" autocomplete="off" autocapitalize="off" spellcheck="false" aria-describedby="status" autofocus><button id="submit" type="submit">Verify and continue</button></form><div id="status" class="status" role="status" aria-live="polite"></div><div class="note">The original request continues in the group where you started it.</div></main>
<script>
(()=>{const tg=window.Telegram&&window.Telegram.WebApp,form=document.getElementById('form'),pin=document.getElementById('pin'),button=document.getElementById('submit'),status=document.getElementById('status');if(tg){tg.ready();tg.expand();}const start=(tg&&tg.initDataUnsafe&&tg.initDataUnsafe.start_param)||new URLSearchParams(location.search).get('tgWebAppStartParam')||'';const challenge=/^pin_[A-Za-z0-9_-]{32}$/.test(start)?start.slice(4):'';const show=(text,type='')=>{status.textContent=text;status.className='status '+type};if(!tg||!tg.initData||!/^[A-Za-z0-9_-]{32}$/.test(challenge)){form.hidden=true;show('Open this form from the PIN button in the original Telegram chat.','error');return;}form.addEventListener('submit',async event=>{event.preventDefault();const secret=pin.value;pin.value='';if(!/^\\d{6,12}$/.test(secret)){show('Enter 6 to 12 numbers.','error');pin.focus();return;}button.disabled=true;show('Checking…');try{const response=await fetch('${SUBMIT_PATH}',{method:'POST',headers:{'content-type':'application/json','x-telegram-init-data':tg.initData},cache:'no-store',credentials:'omit',body:JSON.stringify({challenge,pin:secret})});const data=await response.json().catch(()=>({}));if(!response.ok)throw new Error(data.message||'PIN verification failed.');show('Verified. Returning to the original chat.','ok');form.hidden=true;setTimeout(()=>tg.close(),700);}catch(error){show(error.message||'PIN verification failed.','error');button.disabled=false;pin.focus();}});})();
</script></body></html>`;

const configFile = () => {
  try { return JSON.parse(readFileSync(join(process.env.HOME || '', '.openclaw', 'openclaw.json'), 'utf8')); }
  catch { return null; }
};

export function validateTelegramInitData(raw, token, { now = () => Date.now(), maxAgeS = INIT_DATA_MAX_AGE_S } = {}) {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_INIT_DATA || typeof token !== 'string') throw Error('invalid');
  const pairs = [...new URLSearchParams(raw).entries()];
  const fields = new Map(pairs);
  if (fields.size !== pairs.length || !fields.has('hash')) throw Error('invalid');
  const received = fields.get('hash'); fields.delete('hash');
  if (!/^[a-f0-9]{64}$/.test(received)) throw Error('invalid');
  const check = [...fields].sort(([a],[b]) => a.localeCompare(b)).map(([key,value]) => `${key}=${value}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  const expected = createHmac('sha256', secret).update(check).digest();
  const supplied = Buffer.from(received, 'hex');
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw Error('invalid');
  const authDate = Number(fields.get('auth_date'));
  const age = Math.floor(now() / 1000) - authDate;
  if (!Number.isSafeInteger(authDate) || age < -60 || age > maxAgeS) throw Error('expired');
  let user; try { user = JSON.parse(fields.get('user')); } catch { throw Error('invalid'); }
  if (!Number.isSafeInteger(user?.id) || user.id <= 0) throw Error('invalid');
  return { ...user, start_param: fields.get('start_param') ?? null };
}

const json = (res, status, body) => {
  const encoded = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'private, no-store, max-age=0');
  res.setHeader('pragma', 'no-cache');
  res.setHeader('x-content-type-options', 'nosniff');
  res.end(encoded);
};
const html = res => {
  res.statusCode = 200;
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.setHeader('cache-control', 'private, no-store, max-age=0');
  res.setHeader('pragma', 'no-cache');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('content-security-policy', "default-src 'none'; script-src https://telegram.org 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; frame-ancestors https://web.telegram.org https://*.telegram.org");
  res.end(APP_HTML);
};
const readBody = req => new Promise((resolve, reject) => {
  let size = 0, body = '';
  req.setEncoding('utf8');
  req.on('data', chunk => { size += Buffer.byteLength(chunk); if (size > MAX_BODY) reject(Error('large')); else body += chunk; });
  req.on('end', () => resolve(body)); req.on('error', reject);
});

export function createPinMiniAppHandler({ auth, token = () => null, now = () => Date.now(), resumeRequest = async () => false } = {}) {
  return async (req, res) => {
    const path = new URL(req.url || '/', 'https://alfred.ai').pathname;
    if (req.method === 'GET' && path === APP_PATH) { html(res); return true; }
    if (req.method !== 'POST' || path !== SUBMIT_PATH) { json(res, 404, { ok: false, message: 'Not found.' }); return true; }
    if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) { json(res, 415, { ok: false, message: 'Invalid request.' }); return true; }
    let body; try { body = JSON.parse(await readBody(req)); } catch { json(res, 400, { ok: false, message: 'Invalid request.' }); return true; }
    if (!body || Object.keys(body).sort().join(',') !== 'challenge,pin' || !CHALLENGE_RE.test(body.challenge) || !PIN_RE.test(body.pin)) { json(res, 400, { ok: false, message: 'Enter 6 to 12 numbers.' }); return true; }
    let user; try { user = validateTelegramInitData(req.headers['x-telegram-init-data'], token(), { now }); }
    catch (error) { json(res, 401, { ok: false, message: error.message === 'expired' ? 'Telegram sign-in expired. Reopen the form.' : 'Open this form from Alfred in Telegram.' }); return true; }
    if (user.start_param !== `pin_${body.challenge}`) { body.pin = ''; json(res, 403, { ok: false, message: 'Reopen the PIN form from the original request.' }); return true; }
    const result = auth.submitChallenge(body.challenge, String(user.id), body.pin);
    body.pin = ''; // keep the secret out of any retained object after validation
    if (!result.ok) {
      const responses = { denied:[403,'This PIN request belongs to another person.'], expired:[410,'This PIN request expired. Start again in the group.'], used:[409,'This PIN request was already used.'], no_pin:[409,'No PIN is set for this account.'], locked:[429,'Too many attempts. Try again in 15 minutes.'], wrong:[401,'That PIN did not match.'] };
      const [status,message] = responses[result.reason] || [400,'PIN verification failed.']; json(res,status,{ok:false,message}); return true;
    }
    let resumed = true;
    for (const item of result.resume) resumed = (await resumeRequest(item, String(user.id))) === true && resumed;
    if (!resumed) {
      await auth.failRequest?.(result.binding?.requestId);
      json(res, 503, { ok: false, message: 'PIN accepted, but the original request could not restart. Tap Resend on the original request.' }); return true;
    }
    json(res, 200, { ok: true }); return true;
  };
}

export function registerPinMiniApp(api, { auth, readConfig = configFile, resumeRequest } = {}) {
  const handler = createPinMiniAppHandler({ auth,
    token: () => botToken(api.config) ?? botToken(readConfig()),
    resumeRequest: resumeRequest ?? ((item, ownerId) => resumeInSession(api, item, ownerId)) });
  api.registerHttpRoute({ path: '/api/pin', match: 'prefix', auth: 'plugin', handler });
  return handler;
}
