import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { buildMockBrokerRule } from '@impz/api/test-utils/build-mock-broker-rule';
import type { TestImpd } from '@impz/testing/stand-in/start-test-impd';
import { pick, toSettledResult } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { setupMoveHosts } from '../../test-utils/imp-ops/create-move-hosts';
import { seedMovableImp } from '../../test-utils/imp-ops/seed-movable-imp';
import { runSql } from '../../test-utils/platform/run-sql';

type MoveClient = TestImpd['client'];

function setupTest() {
  const held = {
    call: '',
    reached: Promise.withResolvers<void>(),
    go: Promise.withResolvers<void>(),
  };

  const lost = { call: '', left: 0, answers: new Array<string>() };

  const onTargetCall = async (
    request: Request,
    forward: (request: Request) => Promise<Response>,
  ): Promise<Response> => {
    const call = new URL(request.url).pathname.split('/').at(-1);

    if (call === held.call) {
      held.reached.resolve();

      await held.go.promise;
    }

    const response = await forward(request);

    if (call !== lost.call) {
      return response;
    }

    const answer = await response.clone().text();

    lost.answers.push(answer);

    lost.left -= 1;

    invariant(lost.left < 0, 'the answer was lost');

    return response;
  };

  const moves = { pickWaitMs: () => 5 };

  const start = async () => {
    const hosts = await setupMoveHosts({
      isThroughCore: true,
      receiverHook: onTargetCall,
      source: { boundaries: { moves } },
      target: { boundaries: { moves } },
    });

    return { ...hosts, held, lost };
  };

  return start();
}

test('it brings the imp with every setting to the other host', async () => {
  const ctx = await setupTest();

  await seedMovableImp(ctx.source);

  const before = await ctx.source.client.imps.get({ name: 'dev' });

  await ctx.runMove('dev');

  const after = await ctx.target.client.imps.get({ name: 'dev' });

  expect(after).toMatchObject({
    id: before.id,
    state: 'stopped',
    image: 'base',
    labels: { tier: 'green' },
    vcpus: 3,
    memoryMib: 768,
    maxMemoryMib: 1536,
    cpu: { limit: 1.5, weight: 250 },
    diskMib: 1,
    httpPort: 3456,
    backup: false,
  });
});

test('it brings the image, the service ports and the egress policy', async () => {
  const ctx = await setupTest();

  await seedMovableImp(ctx.source);

  const columns = 'SELECT image_digest, service_ports, egress_policy, egress_allow FROM imps';

  const before = await runSql(ctx.source.db, columns);

  await ctx.runMove('dev');

  const after = await runSql(ctx.target.db, columns);

  expect(before).toHaveLength(1);
  expect(after).toStrictEqual(before);
});

test('it brings the owner, the project, the pending work and the cold boots', async () => {
  const ctx = await setupTest();
  const seeded = await seedMovableImp(ctx.source);

  await ctx.source.client.imps.stop({ name: 'dev' });

  await runSql(
    ctx.source.db,
    `UPDATE imps SET project = 'meadow', owner_iss = 'https://id.example.com', owner_sub = 'fern',
     identity_reset_pending = 1, disk_grow_pending = 1 WHERE id = '${seeded.impId}'`,
  );

  const columns =
    'SELECT project, owner_iss, owner_sub, identity_reset_pending, disk_grow_pending FROM imps';

  const boots = 'SELECT boot_id, cause, at FROM imp_cold_boots ORDER BY at';

  const imps = await runSql(ctx.source.db, columns);
  const coldBoots = await runSql(ctx.source.db, boots);

  await ctx.runMove('meadow/dev');

  const movedImps = await runSql(ctx.target.db, columns);
  const movedBoots = await runSql(ctx.target.db, boots);

  expect(coldBoots).not.toBeEmpty();
  expect({ imps: movedImps, coldBoots: movedBoots }).toStrictEqual({ imps, coldBoots });
});

test('it brings the checkpoint with its ID, label and time', async () => {
  const ctx = await setupTest();
  const seeded = await seedMovableImp(ctx.source);
  const [before] = await ctx.source.client.checkpoints.list({ name: 'dev' });

  await ctx.runMove('dev');

  const moved = await ctx.target.client.checkpoints.list({ name: 'dev' });

  expect(moved.map((each) => pick(each, ['id', 'label', 'createdAt']))).toStrictEqual([
    { id: seeded.checkpointId, label: 'v1', createdAt: before?.createdAt ?? new Date(0) },
  ]);
});

test('it brings the disk, and the checkpoint restores its own', async () => {
  const ctx = await setupTest();
  const seeded = await seedMovableImp(ctx.source);

  await ctx.runMove('dev');

  const disk = ctx.target.storage.resolveImpPaths(seeded.impId).disk;
  const moved = readFileSync(disk).toString('utf8', 0, 1);

  await ctx.target.client.checkpoints.restore({ name: 'dev', checkpoint: 'v1' });

  const restored = readFileSync(disk).toString('utf8', 0, 1);

  expect({ moved, restored }).toStrictEqual({ moved: 'B', restored: 'A' });
});

test('it leaves no imp on the source', async () => {
  const ctx = await setupTest();

  await seedMovableImp(ctx.source);

  await ctx.runMove('dev');

  const left = await ctx.source.client.imps.list({});

  expect(left).toStrictEqual([]);
});

test.each([
  ['a start', (client: MoveClient): Promise<unknown> => client.imps.start({ name: 'dev' })],
  ['a wake', (client: MoveClient): Promise<unknown> => client.imps.wake({ name: 'dev' })],
  ['a sleep', (client: MoveClient): Promise<unknown> => client.imps.sleep({ name: 'dev' })],
  ['a stop', (client: MoveClient): Promise<unknown> => client.imps.stop({ name: 'dev' })],
  [
    'an update',
    (client: MoveClient): Promise<unknown> => client.imps.update({ name: 'dev', httpPort: 9999 }),
  ],
  [
    'a policy change',
    (client: MoveClient): Promise<unknown> =>
      client.imps.setPolicy({ name: 'dev', policy: { mode: 'none' } }),
  ],
  [
    'a grant',
    (client: MoveClient): Promise<unknown> => client.grants.add({ name: 'dev', secret: 'gh' }),
  ],
  ['a removal', (client: MoveClient): Promise<unknown> => client.imps.remove({ name: 'dev' })],
  [
    'a fork',
    (client: MoveClient): Promise<unknown> => client.imps.fork({ source: 'dev', name: 'twin' }),
  ],
  [
    'a checkpoint',
    (client: MoveClient): Promise<unknown> => client.checkpoints.create({ name: 'dev' }),
  ],
  [
    'a restore',
    (client: MoveClient): Promise<unknown> =>
      client.checkpoints.restore({ name: 'dev', checkpoint: 'v1' }),
  ],
  [
    'a checkpoint removal',
    (client: MoveClient): Promise<unknown> =>
      client.checkpoints.remove({ name: 'dev', checkpoint: 'v1' }),
  ],
])('it refuses %s on the source while the move holds the imp', async (_, use) => {
  const ctx = await setupTest();

  await seedMovableImp(ctx.source);

  await ctx.source.client.secrets.add({
    name: 'gh',
    kind: 'static',
    value: 'not-a-real-token',
    rules: [buildMockBrokerRule({ host: 'api.example.com' })],
  });

  ctx.held.call = 'index';

  const moving = ctx.runMove('dev');

  await ctx.held.reached.promise;

  const refused = await toSettledResult(use(ctx.source.client));

  ctx.held.go.resolve();

  await moving;

  expect(refused).toMatchObject({ status: 'rejected', reason: { code: 'MOVING' } });
});

test('it refuses a start on the target until the imp is handed over', async () => {
  const ctx = await setupTest();

  await seedMovableImp(ctx.source);

  ctx.held.call = 'accept';

  const moving = ctx.runMove('dev');

  await ctx.held.reached.promise;

  const listed = await ctx.target.client.imps.list({});
  const refused = await toSettledResult(ctx.target.client.imps.start({ name: 'dev' }));

  ctx.held.go.resolve();

  await moving;

  expect({ listed, refused }).toMatchObject({
    listed: [],
    refused: { status: 'rejected', reason: { code: 'MOVING' } },
  });
});

test('it answers a repeated accept from the record', async () => {
  const ctx = await setupTest();

  await seedMovableImp(ctx.source);

  ctx.lost.call = 'accept';
  ctx.lost.left = 2;

  await ctx.runMove('dev');

  const [first, second, third] = ctx.lost.answers;

  expect({ first, count: ctx.lost.answers.length }).toStrictEqual({
    first: expect.stringContaining('"kind":"moved"'),
    count: 3,
  });

  expect([second, third]).toStrictEqual([first, first]);
});

test('it gives the imp back when the source aborts before the handover', async () => {
  const ctx = await setupTest();

  await seedMovableImp(ctx.source);

  ctx.held.call = 'accept';

  const moving = toSettledResult(ctx.runMove('dev'));

  await ctx.held.reached.promise;

  await ctx.source.client.moves.abort({ name: 'dev' });

  ctx.held.go.resolve();

  const moved = await moving;
  const started = await ctx.source.client.imps.start({ name: 'dev' });

  await waitFor(async () => {
    const hosted = await ctx.target.db.selectFrom('imps').select('id').execute();

    invariant(hosted.length === 0, 'the target still has the imp');
  });

  expect({ moved: moved.status, state: started.state }).toStrictEqual({
    moved: 'rejected',
    state: 'running',
  });
});

test('it refuses an abort after the handover', async () => {
  const ctx = await setupTest();

  await seedMovableImp(ctx.source);

  ctx.held.call = 'done';

  const moving = ctx.runMove('dev');

  await ctx.held.reached.promise;

  const aborted = await toSettledResult(ctx.source.client.moves.abort({ name: 'dev' }));

  ctx.held.go.resolve();

  await moving;

  expect(aborted).toMatchObject({ status: 'rejected', reason: { code: 'CONFLICT' } });
});
