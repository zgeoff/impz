import { expect, test } from 'bun:test';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { removeImp } from '../../../test-utils/platform/remove-imp';
import { runSql } from '../../../test-utils/platform/run-sql';
import { seedImp } from '../../../test-utils/platform/seed-imp';
import { createTestPolicyCore } from '../../../test-utils/services/create-test-policy-core';
import { seedNetworkPolicy } from '../../../test-utils/services/seed-network-policy';

async function setupTest() {
  const database = await createTestDatabase();
  const core = await createTestPolicyCore(database.db);

  return { db: database.db, store: core.store };
}

test('#readPolicy reads the policy that the imp was made with', async () => {
  const ctx = await setupTest();
  const imp = await seedImp(ctx);

  await seedNetworkPolicy(ctx.db, imp.id, { policy: { mode: 'box', allow: ['github.com'] } });

  const policy = await ctx.store.readPolicy(imp.id);

  expect(policy).toStrictEqual({ mode: 'box', allow: ['github.com'] });
});

test('#readPolicy lets an imp with no policy row reach nothing', async () => {
  const ctx = await setupTest();
  const imp = await seedImp(ctx);
  const policy = await ctx.store.readPolicy(imp.id);

  expect(policy).toStrictEqual({ mode: 'none', allow: [] });
});

test('#listMembers lists each member with its project and its place on the host, by network and name', async () => {
  const ctx = await setupTest();
  const web = await seedImp(ctx, { name: 'web', slot: 0, ip: '10.66.0.2' });
  const db = await seedImp(ctx, { name: 'db', project: 'shop', slot: 1, ip: '10.66.0.6' });

  await seedNetworkPolicy(ctx.db, web.id, { networks: ['lab', 'build'] });
  await seedNetworkPolicy(ctx.db, db.id, { networks: ['lab'] });

  const members = await ctx.store.listMembers();

  expect(members).toStrictEqual([
    { network: 'build', impId: web.id, name: 'web', project: null, slot: 0, guestIp: '10.66.0.2' },
    { network: 'lab', impId: db.id, name: 'db', project: 'shop', slot: 1, guestIp: '10.66.0.6' },
    { network: 'lab', impId: web.id, name: 'web', project: null, slot: 0, guestIp: '10.66.0.2' },
  ]);
});

test('#listMembers lists no membership of a destroyed imp', async () => {
  const ctx = await setupTest();
  const web = await seedImp(ctx, { name: 'web', slot: 0, ip: '10.66.0.2' });
  const db = await seedImp(ctx, { name: 'db', slot: 1, ip: '10.66.0.6' });

  await seedNetworkPolicy(ctx.db, web.id, { networks: ['lab'] });
  await seedNetworkPolicy(ctx.db, db.id, { networks: ['lab'] });
  await removeImp(ctx.db, web.id);

  const members = await ctx.store.listMembers();

  expect(members.map((member) => member.name)).toStrictEqual(['db']);
});

test('#listNetworks lists the networks by name', async () => {
  const ctx = await setupTest();
  const imp = await seedImp(ctx);

  await seedNetworkPolicy(ctx.db, imp.id, { networks: ['lab', 'build'] });

  const networks = await ctx.store.listNetworks();

  expect(networks.map((network) => network.name)).toStrictEqual(['build', 'lab']);
});

test('#readNetworkByName finds the network of that name', async () => {
  const ctx = await setupTest();
  const imp = await seedImp(ctx);

  await seedNetworkPolicy(ctx.db, imp.id, { networks: ['lab', 'build'] });

  const network = await ctx.store.readNetworkByName('lab');

  expect(network?.name).toBe('lab');
});

test('#readNetworkByName finds nothing for a name that no network has', async () => {
  const ctx = await setupTest();
  const imp = await seedImp(ctx);

  await seedNetworkPolicy(ctx.db, imp.id, { networks: ['lab'] });

  const network = await ctx.store.readNetworkByName('other');

  expect(network).toBeUndefined();
});

test('#readNetworks names the networks of the imp in order, and no other', async () => {
  const ctx = await setupTest();
  const web = await seedImp(ctx, { name: 'web', slot: 0, ip: '10.66.0.2' });
  const db = await seedImp(ctx, { name: 'db', slot: 1, ip: '10.66.0.6' });

  await seedNetworkPolicy(ctx.db, web.id, { networks: ['lab', 'build'] });
  await seedNetworkPolicy(ctx.db, db.id, { networks: ['shop'] });

  const networks = await ctx.store.readNetworks(web.id);

  expect(networks).toStrictEqual(['build', 'lab']);
});

test.each([
  { path: 'twin', networks: [] },
  { path: 'same', networks: [] },
  { path: 'kept', networks: ['lab'] },
] as const)(
  '#readCopied gives a $path copy the policy, and networks only to a backup',
  async (row) => {
    const ctx = await setupTest();
    const imp = await seedImp(ctx);

    await seedNetworkPolicy(ctx.db, imp.id, {
      policy: { mode: 'box', allow: ['packages.example.test'] },
      networks: ['lab'],
    });

    const copied = await ctx.store.readCopied(row.path, imp.id);

    expect(copied).toStrictEqual({
      mode: 'box',
      allow: ['packages.example.test'],
      networks: [...row.networks],
    });
  },
);

test('#listSlots lists each imp by slot, and closes one whose policy it cannot read', async () => {
  const ctx = await setupTest();
  const web = await seedImp(ctx, { name: 'web', slot: 1, ip: '10.66.0.6' });
  const db = await seedImp(ctx, { name: 'db', slot: 0, ip: '10.66.0.2' });

  await seedNetworkPolicy(ctx.db, web.id, { policy: { mode: 'public', allow: [] } });
  await seedNetworkPolicy(ctx.db, db.id, { policy: { mode: 'open', allow: [] } });
  await runSql(ctx.db, "UPDATE egress_policies SET allow = 'not json' WHERE imp_id = ?", [db.id]);

  const slots = await ctx.store.listSlots();

  expect(slots).toStrictEqual([
    {
      impId: db.id,
      name: 'db',
      slot: 0,
      guestIp: '10.66.0.2',
      policy: { mode: 'none', allow: [] },
      isBuilder: false,
    },
    {
      impId: web.id,
      name: 'web',
      slot: 1,
      guestIp: '10.66.0.6',
      policy: { mode: 'public', allow: [] },
      isBuilder: false,
    },
  ]);
});

test('#readSlot reads nothing for an imp that is gone', async () => {
  const ctx = await setupTest();
  const slot = await ctx.store.readSlot('0198d4a0-0000-7000-8000-000000000000');

  expect(slot).toBeUndefined();
});
