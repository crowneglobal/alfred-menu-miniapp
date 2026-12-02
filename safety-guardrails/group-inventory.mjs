import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORKER_SOURCE } from './groups-worker.mjs';

// I3: a saved, daily-refreshed list of the groups each owner's Telegram account is in.
export const OWNERS = ['1078092674', '6623841750']; // Darren, Fio
export const BOT_USER_ID = 1675873115;
export const INVENTORY_DIR = join(process.env.HOME || '', 'AlfredCode/Alfred-System', 'extensions', 'safety-guardrails', 'group-inventory');
const PYTHON = '/Users/alfredo/AlfredCode/Alfred-System/local-stack/venvs/alfred/bin/python';

function sourceError(code) { const e = new Error(code); e.code = code; return e; }

// Fixed program on stdin; only the owner id varies, and the worker re-checks it against OWNERS.
export function runGroupsSource(ownerId, { spawnProcess = spawn, timeoutMs = 660_000, action = 'groups', groupId, pinSha256, text } = {}) {
  if (!OWNERS.includes(String(ownerId))) return Promise.reject(sourceError('OWNER_PRIVATE_SCOPE_REQUIRED'));
  const payload = { scope: { accountId: 'default', botUserId: BOT_USER_ID, chatId: String(ownerId), threadId: null, senderId: String(ownerId) }, action, ...(groupId ? { groupId: String(groupId) } : {}), ...(pinSha256 ? { pinSha256, text } : {}) };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64');
  const script = WORKER_SOURCE + `\nasyncio.run(main(json.loads(base64.b64decode('${encoded}'))))\n`;
  return new Promise((resolve, reject) => {
    const child = spawnProcess(PYTHON, ['-'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', finished = false;
    const end = (error, value) => { if (finished) return; finished = true; clearTimeout(timer); error ? reject(error) : resolve(value); };
    const timer = setTimeout(() => { child.kill('SIGKILL'); end(sourceError('SOURCE_TIMEOUT')); }, timeoutMs);
    child.on('error', () => end(sourceError('SOURCE_UNAVAILABLE')));
    child.stderr.on('data', () => {}); // Never release remote stderr.
    child.stdout.on('data', chunk => { output += chunk.toString('utf8'); });
    child.stdin.on('error', () => end(sourceError('SOURCE_UNAVAILABLE')));
    child.on('close', code => {
      if (code !== 0) return end(sourceError('SOURCE_UNAVAILABLE'));
      try {
        const result = JSON.parse(output);
        if (result.error) return end(sourceError(/^[A-Z_]{3,80}$/.test(result.error) ? result.error : 'SOURCE_READ_FAILED'));
        if (String(result.ownerId) !== String(ownerId) || (action === 'groups' ? !Array.isArray(result.groups) : action === 'role' ? typeof result.role !== 'string' : typeof result.edited !== 'boolean')) return end(sourceError('SOURCE_SCOPE_MISMATCH'));
        end(null, result);
      } catch { end(sourceError('SOURCE_INVALID_RESPONSE')); }
    });
    child.stdin.end(script);
  });
}

const botToken = cfg => {
  const t = cfg?.channels?.telegram;
  const token = t?.accounts?.default?.botToken ?? t?.botToken;
  return typeof token === 'string' && /^[1-9]\d*:[A-Za-z0-9_-]+$/.test(token) ? token : null;
};

// Bot API getChat only answers for chats the bot belongs to, so ok=true means Alfred is in the group.
// null = could not tell (network/rate limit), never guessed.
export async function alfredMembership(chatIds, cfg, { fetchImpl = globalThis.fetch, concurrency = 8, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  const token = botToken(cfg), out = new Map();
  if (!token) { for (const id of chatIds) out.set(id, null); return out; }
  const queue = [...chatIds];
  async function one(id, attempt = 0) {
    try {
      const res = await fetchImpl(`https://api.telegram.org/bot${token}/getChat?chat_id=${encodeURIComponent(id)}`, { redirect: 'error' });
      const body = await res.json();
      if (body?.ok === true) return true;
      if (body?.error_code === 429 && attempt < 3) { await sleep(((body.parameters?.retry_after ?? 1) + 1) * 1000); return one(id, attempt + 1); }
      return body?.error_code === 400 || body?.error_code === 403 ? false : null;
    } catch { return null; }
  }
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (queue.length) { const id = queue.shift(); out.set(id, await one(id)); }
  }));
  return out;
}

const readJson = path => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
const writeJson = (path, value) => { const tmp = `${path}.${process.pid}.tmp`; writeFileSync(tmp, JSON.stringify(value, null, 1), { mode: 0o600 }); renameSync(tmp, path); };
export const inventoryPath = (ownerId, dir = INVENTORY_DIR) => join(dir, `${ownerId}.json`);

export function diffGroups(previous, current) {
  const before = new Map((previous ?? []).map(g => [g.chatId, g])), after = new Map(current.map(g => [g.chatId, g]));
  return {
    joined: current.filter(g => !before.has(g.chatId)).map(g => ({ chatId: g.chatId, title: g.title })),
    left: [...before.values()].filter(g => !after.has(g.chatId)).map(g => ({ chatId: g.chatId, title: g.title })),
  };
}

export async function refreshInventory(ownerId, { cfg, dir = INVENTORY_DIR, run = runGroupsSource, membership = alfredMembership, now = () => new Date().toISOString() } = {}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = inventoryPath(ownerId, dir), previous = readJson(path);
  const { groups } = await run(ownerId);
  const present = await membership(groups.map(g => g.chatId), cfg);
  const listed = groups.map(g => ({ ...g, alfred: present.get(g.chatId) ?? null }));
  const changes = previous ? diffGroups(previous.groups, listed) : { joined: [], left: [] };
  const at = now();
  const inventory = { ownerId: String(ownerId), refreshedAt: at, count: listed.length,
    withAlfred: listed.filter(g => g.alfred === true).length, withoutAlfred: listed.filter(g => g.alfred === false).length,
    groups: listed, changesSinceLast: changes, previousRefreshAt: previous?.refreshedAt ?? null };
  writeJson(path, inventory);
  if (changes.joined.length || changes.left.length) appendFileSync(join(dir, `${ownerId}-changes.jsonl`), JSON.stringify({ at, ...changes }) + '\n', { mode: 0o600 });
  return inventory;
}

export const loadInventory = (ownerId, dir = INVENTORY_DIR) => readJson(inventoryPath(ownerId, dir));

// P7: rewrite the owner's own PIN message (matched by hash) through their own Telegram session.
export async function editOwnPinMessage(ownerId, pinSha256, text, opts = {}) {
  const r = await runGroupsSource(ownerId, { ...opts, action: 'editpin', pinSha256, text, timeoutMs: opts.timeoutMs ?? 60_000 });
  return r.edited === true;
}

// Live check of one owner's role in one group, through that owner's own Telegram session.
export async function ownerRoleIn(ownerId, groupId, opts = {}) {
  const r = await runGroupsSource(ownerId, { ...opts, action: 'role', groupId, timeoutMs: opts.timeoutMs ?? 60_000 });
  return r.role;
}

// CLI (daily job): node group-inventory.mjs refresh [ownerId ...]. Prints counts only.
async function runInventoryCLI() {
  const cfg = readJson(join(process.env.HOME || '', 'AlfredCode/Alfred-System', 'openclaw.json'));
  const owners = process.argv.slice(3).length ? process.argv.slice(3) : OWNERS;
  let failed = false;
  for (const ownerId of owners) {
    try {
      const inv = await refreshInventory(ownerId, { cfg });
      console.log(`${inv.refreshedAt} owner ${ownerId}: ${inv.count} groups (Alfred in ${inv.withAlfred}, not in ${inv.withoutAlfred}); joined ${inv.changesSinceLast.joined.length}, left ${inv.changesSinceLast.left.length}`);
    } catch (error) { failed = true; console.error(`${new Date().toISOString()} owner ${ownerId}: refresh failed ${error.code ?? 'ERROR'}`); }
  }
  process.exitCode = failed ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === 'refresh') runInventoryCLI().catch(() => { console.error('Group inventory refresh failed'); process.exitCode=1; });
