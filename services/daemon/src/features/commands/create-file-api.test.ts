import { expect, onTestFinished, test } from 'bun:test';
import type { Request as AgentRequest } from '@impz/agent-protocol';
import type { ImpClient } from '@impz/client';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { toSettledResult, toTagged } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import type { LoggedDatabase } from '../../core/events/open-imp-database';
import type { ImpID } from '../../core/tables/types';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';

async function setupTest(options: { customAgent?: boolean } = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const guest = {};
  const requests: AgentRequest[] = [];
  const impReads: string[] = [];

  const wrapDatabase = (db: LoggedDatabase): LoggedDatabase => {
    const counted = db.withPlugin({
      transformQuery: (query) => {
        const node = query.node;

        if (
          node.kind === 'SelectQueryNode' &&
          node.from !== undefined &&
          JSON.stringify(node.from).includes('"name":"imps"') &&
          node.where !== undefined
        ) {
          impReads.push(JSON.stringify(node.where));
        }

        return node;
      },
      transformResult: (query) => Promise.resolve(query.result),
    });

    return Object.assign(counted, {
      log: db.log,
      ...('sqlite' in db ? { sqlite: db.sqlite } : {}),
    });
  };

  const harness = await startTestImpd(stack, {
    ...options,
    ...(options.customAgent !== true && { guest }),
    wrapDatabase,
    onGuestRequest: (request) => {
      if (request.op.startsWith('files.')) {
        requests.push(request);
      }
    },
  });

  return Object.assign(harness, { requests, impReads, stack });
}

test('it reuses the authorized target for a running file write', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  ctx.impReads.length = 0;

  await ctx.client.files.write({ name: imp.name, path: 'notes.txt', content: 'hello' });

  expect(ctx.impReads.filter((where) => where.includes(JSON.stringify(imp.id)))).toHaveLength(5);
});

test('it writes a file through the agent and answers its guest path', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.19.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const written = await ctx.client.files.write({
    name: 'dev',
    path: 'notes/today.json',
    content: '{"title":"kettle"}',
  });

  expect(written).toStrictEqual({ path: '/run/imp/files/notes/today.json' });

  expect(ctx.requests.map((request) => [request.op, request.path])).toStrictEqual([
    ['files.write', 'notes/today.json'],
  ]);

  expect(new TextDecoder().decode(ctx.findGuestFile(imp.id, 'notes/today.json'))).toBe(
    '{"title":"kettle"}',
  );
});

test('it removes a file through the agent and reports that it was there', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.19.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.files.write({ name: 'dev', path: 'notes/today.json', content: '{}' });

  const removed = await ctx.client.files.remove({ name: 'dev', path: 'notes/today.json' });

  expect(removed).toStrictEqual({ removed: true });

  expect(ctx.requests.map((request) => [request.op, request.path])).toStrictEqual([
    ['files.write', 'notes/today.json'],
    ['files.remove', 'notes/today.json'],
  ]);

  expect(ctx.findGuestFile(imp.id, 'notes/today.json')).toBeUndefined();
});

test('it wakes a sleeping imp to write a file and lets it sleep again', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const written = await ctx.client.files.write({ name: 'dev', path: 'note', content: 'hello' });
  const running = await ctx.client.imps.get({ name: 'dev' });

  const uses = ctx.impd.imps.tracker.count(imp.id, 'exec');

  const sleeping = await ctx.client.imps.sleep({ name: 'dev' });

  expect({
    written,
    awake: running.state,
    uses,
    asleep: sleeping.state,
    file: new TextDecoder().decode(ctx.findGuestFile(imp.id, 'note')),
  }).toStrictEqual({
    written: { path: '/run/imp/files/note' },
    awake: 'running',
    uses: 0,
    asleep: 'sleeping',
    file: 'hello',
  });
});

test('it wakes a sleeping imp to remove a file and lets it sleep again', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.files.write({ name: 'dev', path: 'note', content: 'hello' });
  await ctx.client.imps.sleep({ name: 'dev' });

  const result = await ctx.client.files.remove({ name: 'dev', path: 'note' });
  const running = await ctx.client.imps.get({ name: 'dev' });

  const uses = ctx.impd.imps.tracker.count(imp.id, 'exec');

  const sleeping = await ctx.client.imps.sleep({ name: 'dev' });

  expect({
    result,
    awake: running.state,
    uses,
    asleep: sleeping.state,
    file: ctx.findGuestFile(imp.id, 'note'),
  }).toStrictEqual({
    result: { removed: true },
    awake: 'running',
    uses: 0,
    asleep: 'sleeping',
    file: undefined,
  });
});

test('it reports a remove of a missing file as not removed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const removed = await ctx.client.files.remove({ name: 'dev', path: 'notes/today.json' });

  expect(removed).toStrictEqual({ removed: false });
});

test('it refuses a path outside the rule before it reaches the agent', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await expect(
    ctx.client.files.write({ name: 'dev', path: '../etc/passwd', content: 'x' }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

  expect(ctx.requests).toStrictEqual([]);
});

test('it refuses a write to a full tree as BAD_REQUEST with the agent’s reason', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.19.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const agent = await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    stack: ctx.stack,
  });

  agent.failOp('files.write', { code: 'NO_SPACE', message: 'the read-only files are full' });

  await expect(
    ctx.client.files.write({ name: 'dev', path: 'notes/today.json', content: '{}' }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'the read-only files are full' });
});

test('it refuses a write on an agent from before the read-only files as AGENT_OUTDATED', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.18.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const agent = await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    lacks: ['files.write', 'files.remove'],
    stack: ctx.stack,
  });

  await expect(
    ctx.client.files.write({ name: 'dev', path: 'notes/today.json', content: '{}' }),
  ).rejects.toMatchObject({ code: 'AGENT_OUTDATED' });

  expect(agent.requests).toStrictEqual([]);
});

test('it lets an exec-scope token write a file', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.19.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const token = await ctx.client.tokens.create({ name: 'runner', scope: 'exec' });

  const exec = ctx.buildClient(token.secret);

  await exec.files.write({ name: 'dev', path: 'notes/today.json', content: '{}' });

  expect(ctx.requests.map((request) => [request.op, request.path])).toStrictEqual([
    ['files.write', 'notes/today.json'],
  ]);

  expect(new TextDecoder().decode(ctx.findGuestFile(imp.id, 'notes/today.json'))).toBe('{}');
});

test('it refuses a read-scope token’s write as FORBIDDEN', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const token = await ctx.client.tokens.create({ name: 'viewer', scope: 'read' });

  const read = ctx.buildClient(token.secret);

  await expect(
    read.files.write({ name: 'dev', path: 'notes/today.json', content: '{}' }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });

  expect(ctx.requests).toStrictEqual([]);
});

test.each([
  {
    call: 'write',
    run: (client: Pick<ImpClient, 'files'>): Promise<unknown> =>
      client.files.write({ name: 'dev', path: 'notes/today.json', content: '{}' }),
  },
  {
    call: 'remove',
    run: (client: Pick<ImpClient, 'files'>): Promise<unknown> =>
      client.files.remove({ name: 'dev', path: 'notes/today.json' }),
  },
])('it refuses a $call whose token was removed while it waited for the imp', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const token = await ctx.client.tokens.create({ name: 'worker', scope: 'exec' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const held = Promise.withResolvers<void>();

  onTestFinished(() => {
    held.resolve();
  });

  const holding = ctx.imps.withImpId(imp.id, () => held.promise);
  const outcome = toSettledResult(row.run(ctx.buildClient(token.secret)));

  await waitFor(() => {
    expect(ctx.imps.countTurnQueue(imp.id)).toBe(2);
  });

  await ctx.client.tokens.remove({ name: 'worker' });

  held.resolve();

  await holding;

  const settled = await outcome;

  expect({ settled, requests: ctx.requests, wakes: ctx.fake.wakes }).toMatchObject({
    settled: { status: 'rejected', reason: { code: 'UNAUTHORIZED' } },
    requests: [],
    wakes: [],
  });
});

test.each(
  [
    {
      call: 'write',
      run: (client: Pick<ImpClient, 'files'>): Promise<unknown> =>
        client.files.write({ name: 'dev', path: 'notes/today.json', content: '{}' }),
    },
    {
      call: 'remove',
      run: (client: Pick<ImpClient, 'files'>): Promise<unknown> =>
        client.files.remove({ name: 'dev', path: 'notes/today.json' }),
    },
  ].flatMap((each) => [
    { ...each, rights: 'exec grant', reads: 'web', code: 'FORBIDDEN' },
    { ...each, rights: 'sight', reads: 'none', code: 'NOT_FOUND' },
  ]),
)(
  'it answers $code to a $call when the imp leaves the token’s $rights while the call waits for it',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('base');

    const imp = await createReadyImp(ctx.client, {
      name: 'dev',
      labels: { team: 'web', site: 'web' },
    });

    const token = await ctx.client.tokens.create({
      name: 'worker',
      grants: [
        { scope: 'exec', on: { labels: { team: 'web' } } },
        { scope: 'read', on: { labels: { site: row.reads } } },
      ],
    });

    await ctx.client.imps.sleep({ name: 'dev' });

    const held = Promise.withResolvers<void>();

    onTestFinished(() => {
      held.resolve();
    });

    const holding = ctx.imps.withImpId(imp.id, () => held.promise);

    // ahead of the call in the queue, so the labels change while the call waits
    const relabelling = ctx.client.imps.update({ name: 'dev', labels: { site: 'web' } });

    await waitFor(() => {
      expect(ctx.imps.countTurnQueue(imp.id)).toBe(2);
    });

    const outcome = toSettledResult(row.run(ctx.buildClient(token.secret)));

    await waitFor(() => {
      expect(ctx.imps.countTurnQueue(imp.id)).toBe(3);
    });

    held.resolve();

    await holding;
    await relabelling;

    const settled = await outcome;

    expect({ settled, requests: ctx.requests, wakes: ctx.fake.wakes }).toMatchObject({
      settled: { status: 'rejected', reason: { code: row.code } },
      requests: [],
      wakes: [],
    });
  },
);

test.each(
  [
    {
      call: 'write',
      run: (client: Pick<ImpClient, 'files'>): Promise<unknown> =>
        client.files.write({ name: 'dev', path: 'notes/today.json', content: '{}' }),
    },
    {
      call: 'remove',
      run: (client: Pick<ImpClient, 'files'>): Promise<unknown> =>
        client.files.remove({ name: 'dev', path: 'notes/today.json' }),
    },
  ].flatMap((each) => [
    {
      ...each,
      loss: 'token is removed',
      code: 'UNAUTHORIZED',
      lose: (ctx: Awaited<ReturnType<typeof setupTest>>): Promise<unknown> =>
        ctx.client.tokens.remove({ name: 'worker' }),
    },
    {
      ...each,
      loss: 'token loses its exec right alone',
      code: 'FORBIDDEN',
      lose: (ctx: Awaited<ReturnType<typeof setupTest>>, id: string): Promise<unknown> =>
        ctx.impd.tableCore.transact((trx) =>
          ctx.impd.tableCore.imps.writeImp(
            trx,
            { id: toTagged<ImpID>(id), by: 'impd' },
            { labels: { site: 'web' } },
          ),
        ),
    },
  ]),
)('it answers $code to a $call and sends nothing when its $loss during the wake', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, {
    name: 'dev',
    labels: { team: 'web', site: 'web' },
  });

  const token = await ctx.client.tokens.create({
    name: 'worker',
    grants: [
      { scope: 'exec', on: { labels: { team: 'web' } } },
      { scope: 'read', on: { labels: { site: 'web' } } },
    ],
  });

  await ctx.client.imps.sleep({ name: 'dev' });

  const wake = ctx.fake.hold('wake');

  onTestFinished(wake.release);

  const outcome = toSettledResult(row.run(ctx.buildClient(token.secret)));

  await wake.reached;

  await row.lose(ctx, imp.id);

  wake.release();

  const settled = await outcome;

  expect({
    settled,
    requests: ctx.requests,
    wakes: ctx.fake.wakes.length,
    uses: ctx.imps.tracker.count(imp.id, 'exec'),
  }).toMatchObject({
    settled: { status: 'rejected', reason: { code: row.code } },
    requests: [],
    wakes: 1,
    uses: 0,
  });
});

test('it writes a file into an imp in a project by its project and name', async () => {
  const ctx = await setupTest();

  const seeded = await seedProjectImp(
    { db: ctx.impd.db, impd: ctx.impd, createTestImage: ctx.createTestImage },
    { name: 'pr-142', project: 'shop', isRunning: true },
  );

  await ctx.client.files.write({ name: 'shop/pr-142', path: 'notes/today.json', content: '{}' });

  expect(ctx.requests.map((request) => [request.op, request.path])).toStrictEqual([
    ['files.write', 'notes/today.json'],
  ]);

  expect(new TextDecoder().decode(ctx.findGuestFile(seeded.id, 'notes/today.json'))).toBe('{}');
});

test('it keeps files through sleep and wake', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  await ctx.client.files.write({ name: 'box', path: 'notes/draft', content: 'first' });
  await ctx.client.imps.sleep({ name: 'box' });
  await ctx.client.imps.wake({ name: 'box' });

  const result = await ctx.client.files.remove({ name: 'box', path: 'notes/draft' });

  expect(result).toStrictEqual({ removed: true });
});

test('it drops files when the imp stops and boots again', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  await ctx.client.files.write({ name: 'box', path: 'notes/draft', content: 'first' });
  await ctx.client.imps.stop({ name: 'box' });
  await ctx.client.imps.start({ name: 'box' });

  const result = await ctx.client.files.remove({ name: 'box', path: 'notes/draft' });

  expect(result).toStrictEqual({ removed: false });
});

test('it keeps files separate between imps', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });
  await createReadyImp(ctx.client, { name: 'shed', image: 'ubuntu' });

  await ctx.client.files.write({ name: 'box', path: 'draft', content: '' });

  const result = await ctx.client.files.remove({ name: 'shed', path: 'draft' });

  expect(result).toStrictEqual({ removed: false });
});

test('it reports a second removal as missing', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  await ctx.client.files.write({ name: 'box', path: 'draft', content: '' });
  await ctx.client.files.remove({ name: 'box', path: 'draft' });

  const result = await ctx.client.files.remove({ name: 'box', path: 'draft' });

  expect(result).toStrictEqual({ removed: false });
});

test.each([
  { existing: 'notes', path: 'notes/draft' },
  { existing: 'notes/draft', path: 'notes' },
])('it refuses a write to $path when $existing is a file', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  await ctx.client.files.write({ name: 'box', path: row.existing, content: 'first' });

  await expect(
    ctx.client.files.write({ name: 'box', path: row.path, content: 'second' }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

test('it refuses to remove an empty directory after removing its last file', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  await ctx.client.files.write({ name: 'box', path: 'notes/draft', content: 'first' });
  await ctx.client.files.remove({ name: 'box', path: 'notes/draft' });

  await expect(ctx.client.files.remove({ name: 'box', path: 'notes' })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
});
