import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diffGroups, refreshInventory, runGroupsSource } from './group-inventory.mjs';
import { makeGroupInventoryFactory, queryInventory } from './group-inventory-tool.mjs';

const g = (id, title, extra = {}) => ({ chatId: id, title, kind: 'supergroup', role: 'member', joinedAt: null, ...extra });
const dmCtx = id => ({ agentId: 'main', requesterSenderId: id, assertInvocationCurrent() {}, sessionKey: `agent:main:telegram:direct:${id}`,
  messageChannel: 'telegram', agentAccountId: 'default', deliveryContext: { channel: 'telegram', to: `telegram:${id}`, accountId: 'default' } });

test('diff finds joined and left groups', () => {
  assert.deepEqual(diffGroups([g('-1', 'A'), g('-2', 'B')], [g('-2', 'B'), g('-3', 'C')]),
    { joined: [{ chatId: '-3', title: 'C' }], left: [{ chatId: '-1', title: 'A' }] });
});

test('refresh saves counts, Alfred presence and changes since last refresh', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inv-'));
  try {
    const membership = async ids => new Map(ids.map(id => [id, id !== '-2']));
    await refreshInventory('1078092674', { dir, run: async () => ({ groups: [g('-1', 'A'), g('-2', 'B')] }), membership, now: () => 'T1' });
    const inv = await refreshInventory('1078092674', { dir, run: async () => ({ groups: [g('-2', 'B'), g('-3', 'C')] }), membership, now: () => 'T2' });
    assert.equal(inv.count, 2); assert.equal(inv.withAlfred, 1); assert.equal(inv.withoutAlfred, 1);
    assert.deepEqual(inv.changesSinceLast, { joined: [{ chatId: '-3', title: 'C' }], left: [{ chatId: '-1', title: 'A' }] });
    assert.equal(inv.previousRefreshAt, 'T1');
    assert.ok(existsSync(join(dir, '1078092674-changes.jsonl')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the lister refuses anyone but Darren and Fio before starting a worker', async () => {
  let spawned = false;
  await assert.rejects(runGroupsSource('555', { spawnProcess: () => { spawned = true; } }), /OWNER_PRIVATE_SCOPE_REQUIRED/);
  assert.equal(spawned, false);
});

test('the tool only exists in an owner private chat and filters the saved list', async () => {
  const inv = { refreshedAt: 'T', count: 3, withAlfred: 2, withoutAlfred: 1, changesSinceLast: { joined: [], left: [] },
    groups: [g('-1', 'Crowne Banking', { alfred: true, role: 'creator' }), g('-2', 'Family', { alfred: false }), g('-3', 'Banking Ops', { alfred: true })] };
  const f = makeGroupInventoryFactory({ load: id => (id === '6623841750' ? inv : null) });
  assert.equal(f.create(dmCtx('555')), null);
  const tool = f.create(dmCtx('1078092674'));
  await assert.rejects(tool.execute('1', {}), /GROUP_INVENTORY_NOT_BUILT_YET/);
  const out = (await tool.execute('1', { owner: 'fio', titleContains: 'bank', alfred: 'with' })).details;
  assert.equal(out.matching, 2); assert.equal(out.totalGroups, 3);
  assert.equal(queryInventory(inv, { alfred: 'without' }).groups[0].title, 'Family');
});
