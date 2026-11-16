// Camera alert buttons (DRO 2026-11-16): each camera event is one post with
// "Photos" and "Video" buttons. A tap sends that event's pictures or video as
// a quiet reply under the post, once. The event files are written by the Imou
// bridge (projects/imou-tg-bridge/src/eventPost.js).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const EVENTS = path.join(os.homedir(), '.openclaw', 'workspace', 'projects', 'imou-tg-bridge', 'events');

function clockOf(seconds) {
  const d = new Date(seconds * 1000);
  const h = d.getHours();
  return `${h % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')}${h < 12 ? 'am' : 'pm'}`;
}

export function registerCameraButtons(api, { fetchImpl = globalThis.fetch, eventsDir = EVENTS, readFile = (f) => fs.readFileSync(f) } = {}) {
  const busy = new Set();
  api.registerInteractiveHandler({ channel: 'telegram', namespace: 'imou', handler: async (ctx) => {
    const account = ctx.accountId ?? 'default';
    const tg = api.config?.channels?.telegram;
    const token = tg?.accounts?.[account]?.botToken ?? (account === 'default' ? tg?.botToken : null);
    const m = /^([pv]):([\w-]{1,48})$/.exec(String(ctx.callback?.payload ?? ''));
    const chat = String(ctx.callback?.chatId ?? ctx.callbackMessage?.chatId ?? '');
    const post = Number(ctx.callback?.messageId ?? ctx.callbackMessage?.messageId);
    if (typeof token !== 'string' || !token || !m || !chat || !post) return { handled: true };
    const call = async (method, body) => {
      const r = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`,
        body instanceof FormData ? { method: 'POST', body, signal: AbortSignal.timeout(60000) }
          : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
      return r.json().catch(() => ({}));
    };
    // A small pop-up on the tapper's screen; posts nothing in the chat.
    const tell = (text) => (ctx.callbackId ? call('answerCallbackQuery', { callback_query_id: ctx.callbackId, text }).catch(() => {}) : null);
    const [, kind, key] = m;
    const file = path.join(eventsDir, `${key}.json`);
    let event;
    try { event = JSON.parse(readFile(file).toString()); } catch { await tell('This event is no longer stored.'); return { handled: true }; }
    // The post must be the one this event was saved for.
    if (String(event.chat) !== chat || Number(event.messageId) !== post) { await tell('This button does not match its event.'); return { handled: true }; }
    const sentKey = kind === 'p' ? 'photosSent' : 'videoSent';
    if (event[sentKey]) { await tell(kind === 'p' ? 'The photos are already posted under this alert.' : 'The video is already posted under this alert.'); return { handled: true }; }
    if (busy.has(`${key}:${kind}`)) { await tell('Sending now.'); return { handled: true }; }
    busy.add(`${key}:${kind}`);
    try {
      const reply = { chat_id: chat, reply_parameters: JSON.stringify({ message_id: post, allow_sending_without_reply: true }), disable_notification: 'true' };
      if (ctx.threadId != null) reply.message_thread_id = String(ctx.threadId);
      const form = new FormData();
      for (const [k, v] of Object.entries(reply)) form.set(k, v);
      let result;
      if (kind === 'p') {
        const stills = (event.stills || []).filter((f) => fs.existsSync(f)).slice(0, 8);
        if (!stills.length) { await tell('The photos for this event are no longer stored.'); return { handled: true }; }
        await tell('Sending the photos.');
        if (stills.length > 1) {
          form.set('media', JSON.stringify(stills.map((_, i) => ({ type: 'photo', media: `attach://f${i}` }))));
          stills.forEach((f, i) => form.set(`f${i}`, new Blob([readFile(f)]), path.basename(f)));
          result = await call('sendMediaGroup', form);
        } else {
          form.set('photo', new Blob([readFile(stills[0])]), path.basename(stills[0]));
          result = await call('sendPhoto', form);
        }
      } else {
        if (!event.video || !fs.existsSync(event.video)) {
          const recording = event.videoStartedAt && Date.now() / 1000 - event.videoStartedAt < 90;
          await tell(recording ? 'The video is still recording. Tap again in a few seconds.' : 'No video was saved for this event.');
          return { handled: true };
        }
        await tell('Sending the video.');
        const lag = event.time ? Math.max(0, Math.round(event.videoStartedAt - event.time)) : null;
        form.set('caption', lag == null ? 'Live view recorded after the alert' : `Live view recorded ${lag} seconds after the ${clockOf(event.time)} alert`);
        form.set('supports_streaming', 'true');
        form.set('video', new Blob([readFile(event.video)]), 'camera.mp4');
        result = await call('sendVideo', form);
      }
      if (!result?.ok) {
        api.logger?.warn?.(`Camera button send refused: ${String(result?.description ?? 'no answer').slice(0, 120)}`);
        return { handled: true };
      }
      event[sentKey] = Math.floor(Date.now() / 1000);
      fs.writeFileSync(file, JSON.stringify(event), { mode: 0o600 });
    } catch (error) {
      api.logger?.warn?.(`Camera button failed: ${String(error?.message ?? error).slice(0, 120)}`);
    } finally { busy.delete(`${key}:${kind}`); }
    return { handled: true };
  } });
}
