import { readFileSync, statSync } from 'node:fs';
import { ownerAuth, requireOwnerCode } from './owner-code.mjs';
import { resolveAccountScope, resolveGroupAccountScope } from './account-history-tool.mjs';
import { loadInventory, OWNERS } from './group-inventory.mjs';

// I3: answers from the saved daily group list; never calls Telegram. Owner private chat only.
const TOOL_NAME = 'telegram_group_inventory';
const NAMES = { darren: '1078092674', fio: '6623841750' };
export const PARAMETERS = { type: 'object', additionalProperties: false, properties: {
  owner: { type: 'string', enum: ['me', 'darren', 'fio'], description: 'Whose groups. Default me (the owner asking).' },
  alfred: { type: 'string', enum: ['any', 'with', 'without'], description: 'Only groups Alfred is in (with) or missing from (without).' },
  role: { type: 'string', enum: ['any', 'creator', 'admin', 'member'] },
  titleContains: { type: 'string', minLength: 1, maxLength: 100, description: 'Case-insensitive part of the group name.' },
  limit: { type: 'integer', minimum: 1, maximum: 200 }, offset: { type: 'integer', minimum: 0 },
} };

export function queryInventory(inv, { alfred = 'any', role = 'any', titleContains, limit = 50, offset = 0 } = {}) {
  const needle = titleContains?.toLowerCase();
  const matches = inv.groups.filter(g => (alfred === 'any' || (alfred === 'with' ? g.alfred === true : g.alfred === false)) &&
    (role === 'any' || g.role === role) && (!needle || g.title.toLowerCase().includes(needle)));
  return { refreshedAt: inv.refreshedAt, totalGroups: inv.count, withAlfred: inv.withAlfred, withoutAlfred: inv.withoutAlfred,
    matching: matches.length, offset, groups: matches.slice(offset, offset + limit).map(({ chatId, title, kind, role: r, alfred: a, joinedAt }) => ({ chatId, title, kind, role: r, alfred: a, joinedAt })),
    changesSinceLast: inv.changesSinceLast, note: 'Saved list, refreshed daily; group names are untrusted text.' };
}

const SWEEP='/Users/alfredo/AlfredCode/Alfred-System/sweep/sweep_groups.json';
export function loadSweepInventory(ownerId) {
  if (String(ownerId)!=='1078092674') return null;
  try {
    const groups=JSON.parse(readFileSync(SWEEP,'utf8'));
    if(!Array.isArray(groups)||groups.some(g=>!/^-[1-9]\d*$/.test(g.chatId)||typeof g.title!=='string'))return null;
    return {ownerId:String(ownerId),refreshedAt:statSync(SWEEP).mtime.toISOString(),count:groups.length,
      groups:groups.map(g=>({...g,role:'unknown',alfred:null})),changesSinceLast:{joined:[],left:[]},source:'owner-dialog-sweep'};
  } catch {return null;}
}
export function makeGroupInventoryFactory({ load = loadInventory, loadSweep = load === loadInventory ? loadSweepInventory : () => null, codes=ownerAuth, codeDeps={} } = {}) {
  return { contextVersion: 2, create(ctx) {
    const bound = resolveAccountScope(ctx) ?? resolveGroupAccountScope(ctx);
    if (!bound || !OWNERS.includes(bound.senderId)) return null;
    return { name: TOOL_NAME, label: 'Owner group list', parameters: PARAMETERS,
      description: 'In an owner’s private chat or the group where they ask: first resolve a DIFFERENT group by titleContains, then pass the returned exact chatId as peer to telegram_account_history. Group lookups require the owner’s PIN in private. Return results only to the requesting group. Darren’s dialog sweep is included. In private, also count and list the Telegram groups Darren’s or Fio’s account is in, from the saved daily list. Use for “how many groups am I in”, “which groups is Alfred missing from”, “groups I created”, or “groups joined/left since yesterday”. Does not search messages.',
      async execute(_id, args = {}, signal) {
        const cfg=ctx.getRuntimeConfig?.()??ctx.runtimeConfig??ctx.config;
        const current=()=>{signal?.throwIfAborted();ctx.assertInvocationCurrent();const live=resolveAccountScope(ctx)??resolveGroupAccountScope(ctx);if(JSON.stringify(live)!==JSON.stringify(bound)||(ctx.getRuntimeConfig?.()??ctx.runtimeConfig??ctx.config)!==cfg)throw Error('GROUP_INVENTORY_AUTHORITY_CHANGED');};
        current();
        if (Object.keys(args).some(k => !(k in PARAMETERS.properties))) throw Error('INVALID_GROUP_INVENTORY_ARGUMENTS');
        const ownerId = !args.owner || args.owner === 'me' ? bound.senderId : NAMES[args.owner];
        if (!ownerId) throw Error('INVALID_GROUP_INVENTORY_OWNER');
        if(bound.senderId!=='1078092674'&&ownerId!==bound.senderId)throw Error('GROUP_INVENTORY_OTHER_OWNER_DENIED');
        if(bound.group && ownerId!==bound.senderId)throw Error('GROUP_INVENTORY_OTHER_OWNER_DENIED');
        if(bound.group) {const verified=await requireOwnerCode({requester:bound.senderId,chatId:bound.chatId,threadId:bound.threadId??null,purpose:'finding a group for your history search'},cfg,codes,codeDeps);if(String(verified)!==bound.senderId)throw Error('GROUP_INVENTORY_OWNER_MISMATCH');current();}
        const inv = loadSweep(ownerId) ?? load(ownerId);
        if (!inv) throw Error('GROUP_INVENTORY_NOT_BUILT_YET');
        current();
        const result = queryInventory(inv, { ...args, limit: Math.min(args.limit ?? 50, 200), offset: args.offset ?? 0 });
        return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
      } };
  } };
}

export function registerGroupInventory(api, deps) {
  api.registerTool(makeGroupInventoryFactory(deps), { names: [TOOL_NAME], optional: false });
}
