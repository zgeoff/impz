import { expect, mock, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { LoggedDatabase } from '../../core/events/open-imp-database';
import type { ImpID } from '../../core/tables/types';
import { listImps, readImpByName } from '../../platform/db/list-imps';
import { buildStubNft } from '../../test-utils/network/build-stub-nft';
import { buildQueryGate } from '../../test-utils/platform/build-query-gate';
import { buildStatementLog } from '../../test-utils/platform/build-statement-log';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';

async function setupTest(wrapDatabase: (db: LoggedDatabase) => LoggedDatabase = (db) => db) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const nft = buildStubNft();
  const flushPair = mock<(first: string, second: string) => Promise<void>>(() => Promise.resolve());

  const harness = await startTestImpd(stack, {
    runNft: nft.runNft,
    wrapDatabase,
    boundaries: { egress: { flushPair } },
  });

  // assigned, not spread: a spread reads the harness's parts once
  return Object.assign(harness, { nft, flushPair });
}

test('it puts the imps on a network into its set', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });
  await createReadyImp(ctx.client, { name: 'db' });

  await ctx.client.networks.join({ network: 'lab', name: 'db' });

  expect(ctx.nft.scripts.at(-1)).toInclude('elements = { "imp1" . 10.66.0.6, "imp0" . 10.66.0.2 }');
});

test('it answers a second join with the network as it stands', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });
  await createReadyImp(ctx.client, { name: 'db' });

  await ctx.client.networks.join({ network: 'lab', name: 'db' });

  const again = await ctx.client.networks.join({ network: 'lab', name: 'db' });

  expect(again).toStrictEqual({
    name: 'lab',
    imps: ['db', 'web'],
    createdAt: expect.toBeValidDate(),
    warning: null,
  });
});

test('it lists each network with its imps', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });
  await createReadyImp(ctx.client, { name: 'db' });

  await ctx.client.networks.join({ network: 'lab', name: 'db' });

  const networks = await ctx.client.networks.list();

  expect(networks).toStrictEqual([
    { name: 'lab', imps: ['db', 'web'], createdAt: expect.toBeValidDate() },
  ]);
});

test('it refuses a network whose name is taken with CONFLICT', async () => {
  const ctx = await setupTest();

  await ctx.client.networks.create({ name: 'lab' });

  await expect(ctx.client.networks.create({ name: 'lab' })).rejects.toMatchObject({
    code: 'CONFLICT',
  });
});

test('it refuses a join to a network that does not exist with NOT_FOUND', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'web' });

  await expect(ctx.client.networks.join({ network: 'nope', name: 'web' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'network', name: 'nope' },
  });
});

test('it refuses a join of an imp that does not exist with NOT_FOUND', async () => {
  const ctx = await setupTest();

  await ctx.client.networks.create({ name: 'lab' });

  await expect(ctx.client.networks.join({ network: 'lab', name: 'nope' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'imp', name: 'nope' },
  });
});

test('it refuses a leave of an imp that does not exist with NOT_FOUND', async () => {
  const ctx = await setupTest();

  await ctx.client.networks.create({ name: 'lab' });

  await expect(ctx.client.networks.leave({ network: 'lab', name: 'nope' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'imp', name: 'nope' },
  });
});

test('it refuses a delete of a network that does not exist with NOT_FOUND', async () => {
  const ctx = await setupTest();

  await expect(ctx.client.networks.remove({ name: 'nope' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'network', name: 'nope' },
  });
});

test('it takes a leaving imp out of the set', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });
  await createReadyImp(ctx.client, { name: 'db' });

  await ctx.client.networks.join({ network: 'lab', name: 'db' });

  const left = await ctx.client.networks.leave({ network: 'lab', name: 'db' });

  expect(left.imps).toStrictEqual(['web']);
  expect(ctx.nft.scripts.at(-1)).toInclude('elements = { "imp0" . 10.66.0.2 }');
});

test('it drops the flows of a pair that a leave parts', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });
  await createReadyImp(ctx.client, { name: 'db' });

  await ctx.client.networks.join({ network: 'lab', name: 'db' });
  await ctx.client.networks.leave({ network: 'lab', name: 'db' });

  expect(ctx.flushPair).toHaveBeenCalledExactlyOnceWith('10.66.0.2', '10.66.0.6');
});

test('it drops no flows for a leave by an imp that is not on the network', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });
  await createReadyImp(ctx.client, { name: 'db' });

  await ctx.client.networks.leave({ network: 'lab', name: 'db' });

  expect(ctx.flushPair).not.toHaveBeenCalled();
});

test('it keeps the flows of a pair that still shares another network', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });
  await ctx.client.networks.create({ name: 'ops' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab', 'ops'] });
  await createReadyImp(ctx.client, { name: 'db', networks: ['lab', 'ops'] });

  await ctx.client.networks.remove({ name: 'lab' });

  expect(ctx.flushPair).not.toHaveBeenCalled();
});

test('it drops the flows of a pair once no network joins them', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });
  await ctx.client.networks.create({ name: 'ops' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab', 'ops'] });
  await createReadyImp(ctx.client, { name: 'db', networks: ['lab', 'ops'] });

  await ctx.client.networks.remove({ name: 'lab' });
  await ctx.client.networks.remove({ name: 'ops' });

  expect(ctx.flushPair).toHaveBeenCalledExactlyOnceWith('10.66.0.2', '10.66.0.6');
});

test('it takes a deleted network’s set out of the table', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });

  await ctx.client.networks.remove({ name: 'lab' });

  const script = ctx.nft.scripts.at(-1);

  invariant(script !== undefined);

  expect(script).not.toInclude('@net0');
});

test('it leaves no imp when a create names a network that does not exist', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'web' });

  const refused = createReadyImp(ctx.client, { name: 'api', networks: ['nope'] });

  await expect(refused).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'network', name: 'nope' },
  });

  const imps = await listImps(ctx.db);

  expect(imps.map((imp) => imp.name)).toStrictEqual(['web']);
});

test('it refuses a create on a network to a token limited to some imps, even for an imp it may touch', async () => {
  const ctx = await setupTest();

  await ctx.client.networks.create({ name: 'lab' });

  const created = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const limited = ctx.buildClient(created.secret);

  await expect(createReadyImp(limited, { name: 'dev-a', networks: ['lab'] })).rejects.toMatchObject(
    {
      code: 'FORBIDDEN',
    },
  );

  const imps = await listImps(ctx.db);

  expect(imps).toStrictEqual([]);
});

test('it lets a manage token limited to some imps join one of its imps to a network', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  const created = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const limited = ctx.buildClient(created.secret);

  await createReadyImp(limited, { name: 'dev-a' });

  const joined = await limited.networks.join({ network: 'lab', name: 'dev-a' });

  expect(joined.imps).toStrictEqual(['dev-a']);
});

test('it refuses a join to an exec token limited to some imps', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'dev-a' });

  const created = await ctx.client.tokens.create({ name: 'dev', scope: 'exec', imps: ['dev-*'] });

  const limited = ctx.buildClient(created.secret);

  await expect(limited.networks.join({ network: 'lab', name: 'dev-a' })).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });

  const networks = await ctx.client.networks.list();

  expect(networks[0]?.imps).toStrictEqual([]);
});

test('it refuses a join of an imp outside the patterns of a token as not found', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'prod-a' });

  const created = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const limited = ctx.buildClient(created.secret);

  await expect(limited.networks.join({ network: 'lab', name: 'prod-a' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

test('it lets a root token put an imp on a network', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'dev-a' });

  const joined = await ctx.client.networks.join({ network: 'lab', name: 'dev-a' });

  expect(joined.imps).toStrictEqual(['dev-a']);
});

test('it puts the membership back when nft refuses a leave’s table', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });
  await createReadyImp(ctx.client, { name: 'db', networks: ['lab'] });

  ctx.nft.refuse({ reason: 'Error: Could not process rule', times: 1 });

  await expect(ctx.client.networks.leave({ network: 'lab', name: 'db' })).rejects.toMatchObject({
    code: 'FIREWALL_REFUSED',
    message: 'nothing changed: nft exited 1: Error: Could not process rule',
  });

  const networks = await ctx.client.networks.list();

  expect(networks[0]?.imps).toStrictEqual(['db', 'web']);
  expect(ctx.flushPair).not.toHaveBeenCalled();
});

test('it puts back every member, the latest join included, when nft refuses a delete', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });
  await createReadyImp(ctx.client, { name: 'db' });

  await ctx.client.networks.join({ network: 'lab', name: 'db' });

  ctx.nft.refuse({ reason: 'Error: Could not process rule', times: 1 });

  await expect(ctx.client.networks.remove({ name: 'lab' })).rejects.toMatchObject({
    code: 'FIREWALL_REFUSED',
    message: 'nothing changed: nft exited 1: Error: Could not process rule',
  });

  const networks = await ctx.client.networks.list();

  expect(networks.map((network) => [network.name, network.imps])).toStrictEqual([
    ['lab', ['db', 'web']],
  ]);
});

test('it puts back a network with no imps when nft refuses its delete', async () => {
  const ctx = await setupTest();

  await ctx.client.networks.create({ name: 'lab' });

  ctx.nft.refuse({ reason: 'Error: Could not process rule', times: 1 });

  await expect(ctx.client.networks.remove({ name: 'lab' })).rejects.toMatchObject({
    code: 'FIREWALL_REFUSED',
    message: 'nothing changed: nft exited 1: Error: Could not process rule',
  });

  const networks = await ctx.client.networks.list();

  expect(networks.map((network) => [network.name, network.imps])).toStrictEqual([['lab', []]]);
});

test('it puts back every member but one that moves when nft refuses a delete', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'db', networks: ['lab'] });

  const web = await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });

  await updateImpMove(ctx.db, web.id, 'sending');

  ctx.nft.refuse({ reason: 'Error: Could not process rule', times: 1 });

  await expect(ctx.client.networks.remove({ name: 'lab' })).rejects.toMatchObject({
    code: 'POLICY_NOT_IN_FORCE',
    message: '1 imp stays off lab: nft exited 1: Error: Could not process rule',
  });

  const networks = await ctx.client.networks.list();

  expect(networks.map((network) => [network.name, network.imps])).toStrictEqual([['lab', ['db']]]);
});

test('it takes back a new network when nft refuses its table', async () => {
  const ctx = await setupTest();

  ctx.nft.refuse({ reason: 'Error: Could not process rule', times: 1 });

  await expect(ctx.client.networks.create({ name: 'lab' })).rejects.toMatchObject({
    code: 'FIREWALL_REFUSED',
    message: 'nothing changed: nft exited 1: Error: Could not process rule',
  });

  const networks = await ctx.client.networks.list();

  expect(networks).toStrictEqual([]);
});

test('it takes a moving imp that left out of the set on a later sweep when nft refused twice', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });

  const db = await createReadyImp(ctx.client, { name: 'db', networks: ['lab'] });

  await updateImpMove(ctx.db, db.id, 'sending');

  ctx.nft.refuse({ reason: 'Error: Could not process rule', times: 2 });

  await expect(ctx.client.networks.leave({ network: 'lab', name: 'db' })).rejects.toMatchObject({
    code: 'POLICY_NOT_IN_FORCE',
    message: expect.stringMatching(
      /^the imp stays off lab \(.*\), and the rules are tried again every 30 s: /u,
    ),
  });

  await ctx.impd.egress.runSweep();

  expect(ctx.nft.readTable()).toInclude('elements = { "imp0" . 10.66.0.2 }');
  expect(ctx.flushPair).toHaveBeenCalledExactlyOnceWith('10.66.0.2', '10.66.0.6');
});

test('it keeps a new network that an imp joined before nft refused its table', async () => {
  const ctx = await setupTest();

  const hold = ctx.nft.hold(() => true);

  ctx.nft.refuse({ reason: 'Error: Could not process rule', times: 1 });

  const creating = ctx.client.networks.create({ name: 'lab' });

  await hold.reached;
  await seedProjectImp(ctx, { name: 'web', network: 'lab' });

  hold.release();

  await expect(creating).rejects.toMatchObject({
    code: 'POLICY_NOT_IN_FORCE',
    message: expect.stringContaining('network lab stays, because an imp is on it: '),
  });

  const networks = await ctx.client.networks.list();

  expect(networks.map((network) => [network.name, network.imps])).toStrictEqual([['lab', ['web']]]);
});

test('it takes a destroyed imp out of its networks’ sets', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });
  await createReadyImp(ctx.client, { name: 'db', networks: ['lab'] });

  await ctx.client.imps.remove({ name: 'db' });

  expect(ctx.nft.scripts.at(-1)).toInclude('elements = { "imp0" . 10.66.0.2 }');
});

test('it takes a destroyed imp off its networks', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });
  await createReadyImp(ctx.client, { name: 'db', networks: ['lab'] });

  await ctx.client.imps.remove({ name: 'db' });

  const networks = await ctx.client.networks.list();

  expect(networks[0]?.imps).toStrictEqual(['web']);
});

test('it puts a fork on no network', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });

  await ctx.client.imps.fork({ source: 'web', name: 'copy' });

  const networks = await ctx.client.networks.list();

  expect(networks[0]?.imps).toStrictEqual(['web']);
});

test('it warns a box imp that joins next to an open one', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });
  await createReadyImp(ctx.client, { name: 'db' });

  await ctx.client.imps.setPolicy({ name: 'db', policy: { mode: 'box', allow: [] } });

  const joined = await ctx.client.networks.join({ network: 'lab', name: 'db' });

  expect(joined.warning).toBe(
    'db is box, but web on lab is open and can relay for it: a public, box or none imp trusts its open peers',
  );
});

test('it warns an open imp that joins next to a box one', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'db', networks: ['lab'] });

  await ctx.client.imps.setPolicy({ name: 'db', policy: { mode: 'box', allow: [] } });

  await createReadyImp(ctx.client, { name: 'web' });

  const joined = await ctx.client.networks.join({ network: 'lab', name: 'web' });

  expect(joined.warning).toBe(
    'web is open, so db on lab can reach anything through it: a public, box or none imp trusts its open peers',
  );
});

test('it says “are open” when several open imps can relay for a box imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });
  await createReadyImp(ctx.client, { name: 'api', networks: ['lab'] });
  await createReadyImp(ctx.client, { name: 'db' });

  await ctx.client.imps.setPolicy({ name: 'db', policy: { mode: 'box', allow: [] } });

  const joined = await ctx.client.networks.join({ network: 'lab', name: 'db' });

  expect(joined.warning).toBe(
    'db is box, but api, web on lab are open and can relay for it: a public, box or none imp trusts its open peers',
  );
});

test('it says “are public” when several public imps can relay for a none imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });
  await createReadyImp(ctx.client, { name: 'api', networks: ['lab'] });

  await ctx.client.imps.setPolicy({ name: 'web', policy: { mode: 'public', allow: [] } });
  await ctx.client.imps.setPolicy({ name: 'api', policy: { mode: 'public', allow: [] } });

  await createReadyImp(ctx.client, { name: 'db' });

  await ctx.client.imps.setPolicy({ name: 'db', policy: { mode: 'none', allow: [] } });

  const joined = await ctx.client.networks.join({ network: 'lab', name: 'db' });

  expect(joined.warning).toBe(
    'db is none, but api, web on lab are public and can relay for it to the internet: a box or none imp trusts its public peers',
  );
});

test('it warns an imp of a project of an open peer that shares its name', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('base');

  await ctx.client.networks.create({ name: 'lab' });
  await ctx.imps.createImp({ name: 'web', image });
  await ctx.imps.createImp({ name: 'web', image, project: 'forge' });
  await ctx.client.imps.setPolicy({ name: 'forge/web', policy: { mode: 'box', allow: [] } });
  await ctx.client.networks.join({ network: 'lab', name: 'web' });

  const joined = await ctx.client.networks.join({ network: 'lab', name: 'forge/web' });

  expect(joined.warning).toBe(
    'forge/web is box, but web on lab is open and can relay for it: a public, box or none imp trusts its open peers',
  );
});

test('it gives no warning to a join of imps of one policy', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });
  await createReadyImp(ctx.client, { name: 'db' });

  const joined = await ctx.client.networks.join({ network: 'lab', name: 'db' });

  expect(joined.warning).toBeNull();
});

test('it warns a public imp next to an open one that the open one can relay for it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });
  await createReadyImp(ctx.client, { name: 'db', networks: ['lab'] });

  await ctx.client.imps.setPolicy({ name: 'web', policy: { mode: 'public', allow: [] } });

  const warnings = await ctx.client.networks.warnings({ name: 'web' });

  expect(warnings).toStrictEqual([
    'web is public, but db on lab is open and can relay for it: a public, box or none imp trusts its open peers',
  ]);
});

test('it warns a none imp next to a public one that the public one can relay for it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });
  await createReadyImp(ctx.client, { name: 'db', networks: ['lab'] });

  await ctx.client.imps.setPolicy({ name: 'web', policy: { mode: 'public', allow: [] } });
  await ctx.client.imps.setPolicy({ name: 'db', policy: { mode: 'none', allow: [] } });

  const warnings = await ctx.client.networks.warnings({ name: 'db' });

  expect(warnings).toStrictEqual([
    'db is none, but web on lab is public and can relay for it to the internet: a box or none imp trusts its public peers',
  ]);
});

test('it warns a public imp next to a none one that the none one can reach the internet through it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });
  await createReadyImp(ctx.client, { name: 'db', networks: ['lab'] });

  await ctx.client.imps.setPolicy({ name: 'web', policy: { mode: 'public', allow: [] } });
  await ctx.client.imps.setPolicy({ name: 'db', policy: { mode: 'none', allow: [] } });

  const warnings = await ctx.client.networks.warnings({ name: 'web' });

  expect(warnings).toStrictEqual([
    'web is public, so db on lab can reach the internet through it: a box or none imp trusts its public peers',
  ]);
});

test('it has no warnings for an imp on a network of one policy', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });
  await createReadyImp(ctx.client, { name: 'db', networks: ['lab'] });

  const warnings = await ctx.client.networks.warnings({ name: 'db' });

  expect(warnings).toStrictEqual([]);
});

test('it warns an imp whose policy change mixes its network with an open one', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });
  await createReadyImp(ctx.client, { name: 'db', networks: ['lab'] });

  await ctx.client.imps.setPolicy({ name: 'db', policy: { mode: 'none', allow: [] } });

  const warnings = await ctx.client.networks.warnings({ name: 'db' });

  expect(warnings).toStrictEqual([
    'db is none, but web on lab is open and can relay for it: a public, box or none imp trusts its open peers',
  ]);
});

test('it warns once for each of the networks a policy change mixes', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });
  await ctx.client.networks.create({ name: 'ops' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab', 'ops'] });
  await createReadyImp(ctx.client, { name: 'db', networks: ['lab', 'ops'] });

  await ctx.client.imps.setPolicy({ name: 'db', policy: { mode: 'box', allow: [] } });

  const warnings = await ctx.client.networks.warnings({ name: 'db' });

  expect(warnings).toStrictEqual([
    'db is box, but web on lab is open and can relay for it: a public, box or none imp trusts its open peers',
    'db is box, but web on ops is open and can relay for it: a public, box or none imp trusts its open peers',
  ]);
});

test('#readTrustWarnings names an imp that left the caller’s sight in no warning', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });

  const db = await createReadyImp(ctx.client, { name: 'db', networks: ['lab'] });

  await ctx.client.imps.setPolicy({ name: 'db', policy: { mode: 'box', allow: [] } });

  const warnings = await ctx.impd.networks.readTrustWarnings(
    toTagged<ImpID>(db.id),
    (imp) => imp.name !== 'db',
  );

  expect(warnings).toStrictEqual([]);
});

test('it refuses warnings for an imp that does not exist with NOT_FOUND', async () => {
  const ctx = await setupTest();

  await expect(ctx.client.networks.warnings({ name: 'nope' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'imp', name: 'nope' },
  });
});

test('#removeNetwork takes its memberships with it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  const web = await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });

  await ctx.client.networks.remove({ name: 'lab' });
  await ctx.client.networks.create({ name: 'lab' });

  const networks = await ctx.client.networks.list();
  const joined = await ctx.impd.policies.readNetworks(web.id);

  expect(networks.map((network) => network.imps)).toStrictEqual([[]]);
  expect(joined).toStrictEqual([]);
});

test('it takes a moving imp off a network, and refuses to put one on', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });
  await ctx.client.networks.create({ name: 'shop' });

  const web = await createReadyImp(ctx.client, { name: 'web', networks: ['lab'] });

  await updateImpMove(ctx.db, web.id, 'sending');

  const left = await ctx.client.networks.leave({ network: 'lab', name: 'web' });

  const joining = ctx.client.networks.join({ network: 'shop', name: 'web' });

  await expect(joining).rejects.toMatchObject({ code: 'MOVING' });

  const joined = await ctx.impd.policies.readNetworks(web.id);

  expect(left.imps).toStrictEqual([]);
  expect(joined).toStrictEqual([]);
});

test('it refuses a join of an imp a move marked with MOVING', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'web' });

  const imp = await readImpByName(ctx.db, 'web');

  invariant(imp);

  await updateImpMove(ctx.db, imp.id, 'sending');

  await expect(ctx.client.networks.join({ network: 'lab', name: 'web' })).rejects.toMatchObject({
    code: 'MOVING',
  });
});

test('it names no imp the caller cannot see in a join or a leave of a limited token', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'other-a' });

  await ctx.client.imps.setPolicy({ name: 'other-a', policy: { mode: 'public', allow: [] } });
  await ctx.client.networks.join({ network: 'lab', name: 'other-a' });

  const created = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const limited = ctx.buildClient(created.secret);

  await createReadyImp(limited, { name: 'dev-a' });

  await limited.imps.setPolicy({ name: 'dev-a', policy: { mode: 'box', allow: [] } });

  const joined = await limited.networks.join({ network: 'lab', name: 'dev-a' });
  const warnings = await limited.networks.warnings({ name: 'dev-a' });
  const left = await limited.networks.leave({ network: 'lab', name: 'dev-a' });

  expect(joined.imps).toStrictEqual(['dev-a']);
  expect(joined.warning).not.toContain('other-a');
  expect(joined.warning).toContain('1 other imp');
  expect(warnings.join(' ')).not.toContain('other-a');
  expect(left.imps).toStrictEqual([]);
});

test('#createNetwork refuses a caller whose token row is gone, and makes no network', async () => {
  const gate = buildQueryGate('tokens');

  const ctx = await setupTest(gate.wrap);
  const token = await ctx.client.tokens.create({ name: 'agent', scope: 'manage' });

  gate.arm();

  const creating = ctx.buildClient(token.secret).networks.create({ name: 'lab' });

  await gate.reached;

  await ctx.client.tokens.remove({ name: 'agent' });

  gate.release();

  await expect(creating).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const listed = await ctx.client.networks.list();

  expect(listed).toStrictEqual([]);
});

test('#createNetwork reads the caller first in the transaction that writes the network', async () => {
  const ctx = await setupTest();
  const token = await ctx.client.tokens.create({ name: 'agent', scope: 'manage' });

  const log = buildStatementLog(ctx.db);

  await ctx.buildClient(token.secret).networks.create({ name: 'lab' });

  expect(log.readWriteTransaction('networks').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});

test('#removeNetwork refuses a caller whose token row is gone, and keeps the network', async () => {
  const gate = buildQueryGate('tokens');

  const ctx = await setupTest(gate.wrap);

  await ctx.client.networks.create({ name: 'lab' });

  const token = await ctx.client.tokens.create({ name: 'agent', scope: 'manage' });

  gate.arm();

  const removing = ctx.buildClient(token.secret).networks.remove({ name: 'lab' });

  await gate.reached;

  await ctx.client.tokens.remove({ name: 'agent' });

  gate.release();

  await expect(removing).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const listed = await ctx.client.networks.list();

  expect(listed.map((network) => network.name)).toStrictEqual(['lab']);
});

test('#removeNetwork reads the caller first in the transaction that removes the network', async () => {
  const ctx = await setupTest();

  await ctx.client.networks.create({ name: 'lab' });

  const token = await ctx.client.tokens.create({ name: 'agent', scope: 'manage' });

  const log = buildStatementLog(ctx.db);

  await ctx.buildClient(token.secret).networks.remove({ name: 'lab' });

  expect(log.readWriteTransaction('networks').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});

test('#joinNetwork reads the caller in the transaction that adds the member, before the write', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'db' });

  const token = await ctx.client.tokens.create({ name: 'agent', scope: 'manage' });

  const log = buildStatementLog(ctx.db);

  await ctx.buildClient(token.secret).networks.join({ network: 'lab', name: 'db' });

  const statements = log.readWriteTransaction('network_members');

  expect(
    statements.filter((statement) => /"tokens"|into "network_members"/u.test(statement)),
  ).toStrictEqual([
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
    expect.stringMatching(/^insert into "network_members"/u),
  ]);
});

test('#leaveNetwork reads the caller in the transaction that removes the member, before the write', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'db', networks: ['lab'] });

  const token = await ctx.client.tokens.create({ name: 'agent', scope: 'manage' });

  const log = buildStatementLog(ctx.db);

  await ctx.buildClient(token.secret).networks.leave({ network: 'lab', name: 'db' });

  const statements = log.readWriteTransaction('network_members');

  expect(
    statements.filter((statement) => /"tokens"|delete from "network_members"/u.test(statement)),
  ).toStrictEqual([
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
    expect.stringMatching(/^delete from "network_members"/u),
  ]);
});

test('#joinNetwork refuses a caller whose token was removed, and adds no member', async () => {
  const gate = buildQueryGate('tokens');

  const ctx = await setupTest(gate.wrap);

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'db' });

  const token = await ctx.client.tokens.create({ name: 'agent', scope: 'manage' });

  gate.arm();

  const joining = ctx.buildClient(token.secret).networks.join({ network: 'lab', name: 'db' });

  await gate.reached;

  await ctx.client.tokens.remove({ name: 'agent' });

  gate.release();

  await expect(joining).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const lab = await ctx.client.networks.list();

  expect(lab.map((network) => network.imps)).toStrictEqual([[]]);
});

test('#leaveNetwork refuses a caller whose token was removed, and keeps the member', async () => {
  const gate = buildQueryGate('tokens');

  const ctx = await setupTest(gate.wrap);

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'db', networks: ['lab'] });

  const token = await ctx.client.tokens.create({ name: 'agent', scope: 'manage' });

  gate.arm();

  const leaving = ctx.buildClient(token.secret).networks.leave({ network: 'lab', name: 'db' });

  await gate.reached;

  await ctx.client.tokens.remove({ name: 'agent' });

  gate.release();

  await expect(leaving).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const lab = await ctx.client.networks.list();

  expect(lab.map((network) => network.imps)).toStrictEqual([['db']]);
});
