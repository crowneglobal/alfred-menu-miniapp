import { createHash } from 'node:crypto';
import { openSync, fstatSync, readSync, closeSync, constants } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isAbsolute } from 'node:path';
// Use the installed native presentation normalizer, including its approval and
// button validation. Its exact hash is included in the deployment manifest.
import { f as normalizeMessagePresentation, v as renderMessagePresentationFallbackText } from '/opt/homebrew/lib/node_modules/openclaw/dist/payload-B9AxxNvV.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const stable = value => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
const MAX_FILE_BYTES = 25 * 1024 * 1024;

function mediaIdentity(source) {
  if (typeof source !== 'string' || !source.trim()) return null;
  const value = source.trim();
  // Local gateway staging may copy the same asset to a different path. Bind the
  // bytes, never treat an arbitrary new path as equivalent. No network reads.
  let fd;
  try {
    const path = value.startsWith('file://') ? fileURLToPath(value) : value;
    if (!isAbsolute(path)) return /^https?:\/\//i.test(value) ? { url: value } : null;
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > MAX_FILE_BYTES) return null;
    const data = Buffer.alloc(before.size + 1);
    let length = 0;
    while (length < data.length) {
      const count = readSync(fd, data, length, data.length - length, null);
      if (!count) break;
      length += count;
    }
    const after = fstatSync(fd);
    if (length !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs) return null;
    return { sha256: hash(data.subarray(0, length)), size: length };
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function manualPayloadFromParams(params) {
  if (!params || params.buffer || params.attachments?.length || params.interactive || params.location
      || params.voiceText || params.asVoice || params.audioAsVoice || params.asVideoNote
      || params.buttons || params.channelData || params.delivery || params.pin) return null;
  const text = typeof params.message === 'string' && params.message.trim() ? params.message
    : typeof params.caption === 'string' ? params.caption : '';
  if (params.message != null && typeof params.message !== 'string') return null;
  const first = params.media ?? params.mediaUrl ?? params.path ?? params.filePath ?? params.fileUrl ?? params.image;
  if (params.mediaUrls != null && !Array.isArray(params.mediaUrls)) return null;
  const mediaUrls = [...new Set([first, ...params.mediaUrls ?? []].filter(Boolean))];
  return { text, mediaUrls, ...(params.presentation ? { presentation: params.presentation } : {}) };
}

function describePayload(payload) {
  if (!payload || typeof payload !== 'object' || payload.interactive || payload.location
      || payload.spokenText || payload.audioAsVoice || payload.videoAsNote || payload.delivery
      || payload.channelData || payload.attachments?.some(a => Object.keys(a).some(k => k !== 'path'))) return null;
  const text = payload.text ?? '';
  if (typeof text !== 'string') return null;
  const presentation = normalizeMessagePresentation(payload.presentation);
  if (payload.presentation && !presentation) return null;
  if (payload.mediaUrls != null && !Array.isArray(payload.mediaUrls)) return null;
  const urls = [...new Set([payload.mediaUrl, ...payload.mediaUrls ?? []].filter(Boolean).map(s => typeof s === 'string' ? s.trim() : s))];
  if (urls.length > 10) return null;
  const media = urls.map(mediaIdentity);
  if (media.some(item => !item) || media.reduce((bytes, item) => bytes + (item.size ?? 0), 0) > MAX_FILE_BYTES) return null;
  const fallback = presentation ? renderMessagePresentationFallbackText({ presentation }) : '';
  // Native Telegram may materialize presentation fallback text before hooks.
  // Only that exact deterministic rendering is equivalent to the raw caption.
  const content = !fallback || text.includes(fallback) ? text : [text, fallback].filter(Boolean).join('\n\n');
  const rich = media.length > 0 || Boolean(presentation);
  const digest = hash(stable({ content, media, presentation: presentation ?? null }));
  return { content, digest, rich, mediaIdentities: media, dedupContent: rich ? `${content}\n[payload:${digest}]` : content };
}

export function describeManualPayload(payload) {
  try { return describePayload(payload); } catch { return null; }
}

export function describeManualParams(params) {
  try {
    const payload = manualPayloadFromParams(params);
    return payload ? describeManualPayload(payload) : null;
  } catch { return null; }
}
