import { WORKER_SOURCE as WORKER } from './worker-source.mjs';
import { createAttachmentSpool } from './attachment-spool.mjs';
import { spawn } from 'node:child_process';

const BOT = 1675873115;
const PYTHON = '/Users/alfredo/AlfredCode/Alfred-System/local-stack/venvs/alfred/bin/python';
function sourceError(code) { const e = new Error(code); e.code = code; return e; }
function scopePayload(scope) {
  if (scope?.botUserId !== BOT) throw sourceError('UNSUPPORTED_BOT_ACCOUNT');
  return { accountId: scope.accountId, botUserId: scope.botUserId, chatId: scope.chatId,
    threadId: scope.threadId ?? null, currentMessageId: scope.currentMessageId ?? null };
}

// Fixed stdin program and fixed destination. No shell text, paths, credentials,
// chat selectors, or subprocess options can be supplied through model arguments.
export async function runFixedSource(payload, { spawnProcess = spawn, signal } = {}) {
  if (signal?.aborted) return Promise.reject(sourceError('SOURCE_ABORTED'));
  if (payload?.scope?.botUserId !== BOT) return Promise.reject(sourceError('UNSUPPORTED_BOT_ACCOUNT'));
  const spool = payload.action === 'download' ? await createAttachmentSpool() : null;
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64');
  const script = (spool ? 'DOWNLOAD_PATH = ' + JSON.stringify(spool.path) + '\n' : '') + WORKER + `\nasyncio.run(main(json.loads(base64.b64decode('${encoded}'))))\n`;
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawnProcess(PYTHON, ['-'], { stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch { Promise.resolve(spool?.cleanup()).finally(() => reject(sourceError('SOURCE_UNAVAILABLE'))); return; }
    let output = '', finished = false;
    const abort = () => { child.kill('SIGKILL'); end(sourceError('SOURCE_ABORTED')); };
    const end = (error, value) => {
      if (finished) return;
      finished = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      if (error) Promise.resolve(spool?.cleanup()).finally(() => reject(error));
      else resolve(value);
    };
    const timer = setTimeout(() => { child.kill('SIGKILL'); end(sourceError('SOURCE_TIMEOUT')); }, spool ? 910_000 : 50_000);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) { abort(); return; }
    child.on('error', () => end(sourceError('SOURCE_UNAVAILABLE')));
    child.stderr.on('data', () => {}); // Do not release arbitrary remote stderr.
    child.stdout.on('data', chunk => {
      output += chunk.toString('utf8');
      if (Buffer.byteLength(output) > 30 * 1024 * 1024) {
        child.kill('SIGKILL'); end(sourceError('SOURCE_RESPONSE_TOO_LARGE'));
      }
    });
    child.stdin.on('error', () => end(sourceError('SOURCE_UNAVAILABLE')));
    child.on('close', code => {
      if (code !== 0) return end(sourceError('SOURCE_UNAVAILABLE'));
      try {
        const result = JSON.parse(output);
        if (result.error) {
          const safe = /^[A-Z_]{3,80}$/.test(result.error) ? result.error : 'SOURCE_READ_FAILED';
          return end(sourceError(safe));
        }
        if (spool) result.attachmentSpool = spool;
        end(null, result);
      } catch { end(sourceError('SOURCE_INVALID_RESPONSE')); }
    });
    child.stdin.end(script);
  });
}

