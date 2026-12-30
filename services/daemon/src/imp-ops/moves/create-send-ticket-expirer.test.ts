import { expect, onTestFinished, test } from 'bun:test';
import { queueOperation, readOpenOperations, readOperation } from '@impz/durable';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { ARTIFACT_PUBLISH_KIND } from '../../features/moves/sets/constants';
import { createMemoryArtifactRepository } from '../../test-utils/imp-ops/create-memory-artifact-repository';
import { createSetPeer } from '../../test-utils/imp-ops/create-set-peer';
import { buildOperationKiller } from '../../test-utils/platform/build-operation-killer';
import { runSql } from '../../test-utils/platform/run-sql';
import { readArtifactHolders } from '../../test-utils/vm/read-artifact-holders';
import { createSendTicketExpirer } from './create-send-ticket-expirer';

async function setupTest() {
  const peer = await createSetPeer();
  const published = await peer.publishSleep();

  const expirer = createSendTicketExpirer(peer.tickets);

  return {
    peer,
    sleep: published.sleep,
    reconcile: () =>
      expirer.reconcile({
        signal: new AbortController().signal,
        log: { warning: () => {} },
        startOperation: () => Promise.reject(new Error('the expirer starts no operation')),
      }),
    readRecord: async () => {
      const tickets = await runSql(peer.source.db, 'SELECT id FROM move_send_tickets');
      const outcomes = await runSql(peer.source.db, 'SELECT ticket_id FROM move_send_outcomes');
      const reads = await runSql(peer.source.db, 'SELECT ticket_id FROM move_send_reads LIMIT 1');

      return { tickets, outcomes, reads };
    },
  };
}

test('it reports a change when a ticket past 24 h is aborted', async () => {
  const ctx = await setupTest();

  ctx.peer.source.clock.advance(24 * 60 * 60 * 1000 + 1);

  const result = await ctx.reconcile();

  expect(result).toStrictEqual({
    outcome: 'changed',
    summary: 'aborted 1 expired send ticket(s), removed 0 finished one(s)',
  });
});

test('it reports no change while every ticket is within its 24 h', async () => {
  const ctx = await setupTest();
  const result = await ctx.reconcile();

  expect(result).toStrictEqual({
    outcome: 'unchanged',
    summary: 'aborted 0 expired send ticket(s), removed 0 finished one(s)',
  });
});

test('it removes an aborted ticket with its reads and outcome once it expired more than 7 days ago', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();
  await ctx.peer.post('abort');

  ctx.peer.source.clock.advance(8 * 24 * 60 * 60 * 1000 + 1);

  const result = await ctx.reconcile();
  const record = await ctx.readRecord();

  expect({ result, record }).toStrictEqual({
    result: {
      outcome: 'changed',
      summary: 'aborted 0 expired send ticket(s), removed 1 finished one(s)',
    },
    record: { tickets: [], outcomes: [], reads: [] },
  });
});

test('it removes a moved ticket whose done finished once it expired more than 7 days ago', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();
  await ctx.peer.post('accept');
  await ctx.peer.post('done');

  ctx.peer.source.clock.advance(8 * 24 * 60 * 60 * 1000 + 1);

  await ctx.reconcile();

  const record = await ctx.readRecord();

  expect(record).toStrictEqual({ tickets: [], outcomes: [], reads: [] });
});

test('it keeps an aborted ticket that expired exactly 7 days ago', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();
  await ctx.peer.post('abort');

  ctx.peer.source.clock.advance(8 * 24 * 60 * 60 * 1000);

  await ctx.reconcile();

  const record = await ctx.readRecord();

  expect(record).toStrictEqual({
    tickets: [{ id: 't1' }],
    outcomes: [{ ticket_id: 't1' }],
    reads: [{ ticket_id: 't1' }],
  });
});

test('it keeps a moved ticket with no done long after its expiry, since the sender keeps its files', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();
  await ctx.peer.post('accept');

  ctx.peer.source.clock.advance(30 * 24 * 60 * 60 * 1000);

  await ctx.reconcile();

  const record = await ctx.readRecord();

  expect(record).toStrictEqual({
    tickets: [{ id: 't1' }],
    outcomes: [{ ticket_id: 't1' }],
    reads: [{ ticket_id: 't1' }],
  });
});

test('it keeps a moved ticket whose done a restart cut short, long after its expiry', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();
  await ctx.peer.post('accept');

  await runSql(ctx.peer.source.db, 'UPDATE move_send_tickets SET done_requested_at = 1');

  ctx.peer.source.clock.advance(30 * 24 * 60 * 60 * 1000);

  await ctx.reconcile();

  const record = await ctx.readRecord();

  expect(record).toStrictEqual({
    tickets: [{ id: 't1' }],
    outcomes: [{ ticket_id: 't1' }],
    reads: [{ ticket_id: 't1' }],
  });
});

test('it retries ended-ticket holds deferred at startup before the prune cutoff', async () => {
  const ctx = await setupTest();

  const source = ctx.peer.source;
  const holder = 'set:move/t1';

  const shared = await source.createSleep('imp-a', { vmstate: 'shared', mem: 'sibling' });
  const unused = await source.createSleep('imp-a', { vmstate: 'pending', mem: 'unused' });

  await source.sets.publishSet({
    name: 'shared',
    repository: 'peer',
    artifactIds: [shared.id],
    holder,
    annotations: {},
  });

  const publish = await source.runner.start(source.sets.definitions[0], {
    params: {
      requestId: 'pending',
      name: 'pending',
      repositoryKind: 'peer',
      holder,
      artifactIds: [unused.id],
      annotations: {},
      streamIds: [],
    },
    principal: 'impd',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await source.artifacts.holdArtifact(unused.id, { holder });
  await ctx.peer.post('abort');
  await ctx.peer.tickets.recover();
  await ctx.reconcile();

  const before = await runSql(
    source.db,
    'SELECT artifact_id FROM artifact_holders WHERE holder=? ORDER BY artifact_id',
    [holder],
  );

  await source.runner.cancel(publish.operationId);
  await source.runner.run(publish.operationId);
  await ctx.reconcile();

  const after = await runSql(
    source.db,
    'SELECT artifact_id FROM artifact_holders WHERE holder=? ORDER BY artifact_id',
    [holder],
  );

  const record = await ctx.readRecord();

  expect({ before, after, record }).toStrictEqual({
    before: [ctx.sleep.id, shared.id, unused.id].toSorted().map((id) => ({ artifact_id: id })),
    after: [{ artifact_id: shared.id }],
    record: { tickets: [{ id: 't1' }], outcomes: [{ ticket_id: 't1' }], reads: [] },
  });
});

test.each([
  { end: 'abort', prepare: () => Promise.resolve() },
  {
    end: 'done',
    prepare: async (ctx: Awaited<ReturnType<typeof setupTest>>) => {
      await ctx.peer.readSet();
      await ctx.peer.post('accept');
    },
  },
] as const)('it retries holds deferred by $end after startup', async (row) => {
  const enteredIndex = Promise.withResolvers<void>();
  const finishIndex = Promise.withResolvers<void>();

  onTestFinished(() => {
    finishIndex.resolve();
  });

  const ctx = await setupTest();

  const source = ctx.peer.source;
  const holder = 'set:move/t1';

  const shared = await source.createSleep('imp-b', { vmstate: 'shared', mem: 'sibling' });
  const pending = await source.createSleep('imp-b', { vmstate: 'pending', mem: 'unused' });

  await ctx.peer.tickets.recover();

  await source.sets.publishSet({
    name: 'shared',
    repository: 'peer',
    artifactIds: [shared.id],
    holder,
    annotations: {},
  });

  const memory = createMemoryArtifactRepository();

  const publisher = source.createHost({
    repositories: {
      registry: {
        ...memory.repository,
        putIndex: async () => {
          enteredIndex.resolve();

          await finishIndex.promise;

          throw new Error('the index could not be published');
        },
      },
    },
  });

  const publishing = publisher.sets.publishSet({
    name: 'pending',
    repository: 'registry',
    artifactIds: [pending.id],
    holder,
    annotations: {},
  });

  ignoreRejection(publishing, 'the test observes the failed publication');

  await enteredIndex.promise;

  await row.prepare(ctx);

  const ended = await ctx.peer.post(row.end);

  await ctx.reconcile();

  const before = await runSql(
    source.db,
    'SELECT artifact_id FROM artifact_holders WHERE holder=? ORDER BY artifact_id',
    [holder],
  );

  finishIndex.resolve();

  await expect(publishing).rejects.toThrow('the index could not be published');

  await ctx.reconcile();

  const record = await ctx.readRecord();

  const after = await runSql(source.db, 'SELECT artifact_id FROM artifact_holders WHERE holder=?', [
    holder,
  ]);

  const indexes = await runSql(source.db, 'SELECT name FROM set_indexes');

  const pendingBytes = source.readStoredFile(pending.id, 'vmstate');
  const heldDuringPublish = [pending.id, shared.id, ctx.sleep.id];

  expect({
    status: ended.status,
    before,
    after,
    indexes,
    pendingBytes,
    tickets: record.tickets,
  }).toStrictEqual({
    status: 200,
    before: heldDuringPublish.toSorted().map((id) => ({ artifact_id: id })),
    after: [{ artifact_id: shared.id }],
    indexes: [{ name: 'shared' }],
    pendingBytes: 'pending',
    tickets: [{ id: 't1' }],
  });
});

test('it keeps the shared artifact when done overlaps a successful publication', async () => {
  const resume = Promise.withResolvers<void>();

  onTestFinished(() => {
    resume.resolve();
  });

  const ctx = await setupTest();

  const source = ctx.peer.source;
  const holder = 'set:move/t1';

  const pause = buildOperationKiller({
    stopAt: 1,
    moment: 'after-commit',
    step: { kind: ARTIFACT_PUBLISH_KIND, name: 'index', state: 'running' },
    pauseAfterCommit: () => resume.promise,
  });

  const pausedDb = pause.wrap(source.db);

  const publisher = source.createHost({
    withTransaction: (run) => pausedDb.transaction().execute(run),
  });

  await ctx.peer.readSet();
  await ctx.peer.post('accept');

  const publishing = publisher.sets.publishSet({
    name: 'shared',
    repository: 'peer',
    artifactIds: [ctx.sleep.id],
    holder,
    annotations: {},
  });

  ignoreRejection(publishing, 'the test waits for the publication after it resumes');

  await pause.stopped;

  const [pending] = await readOpenOperations(source.db, { kind: ARTIFACT_PUBLISH_KIND });

  invariant(pending);

  const before = await readArtifactHolders(source.db, ctx.sleep.id);
  const done = await ctx.peer.post('done');

  await ctx.reconcile();

  const during = await readArtifactHolders(source.db, ctx.sleep.id);
  const setsDuring = await runSql(source.db, 'SELECT name FROM set_indexes');

  resume.resolve();

  await publishing;

  await ctx.reconcile();

  const after = await readArtifactHolders(source.db, ctx.sleep.id);
  const indexes = await runSql(source.db, 'SELECT name, holder FROM set_indexes');

  const bytes = source.readStoredFile(ctx.sleep.id, 'vmstate');
  const heldWhilePublishing = [`operation:${pending.id}`, holder];

  expect({ done, before, during, setsDuring, after, indexes, bytes }).toStrictEqual({
    done: { status: 200, body: { outcome: 'moved', phase: 'committed' } },
    before: heldWhilePublishing,
    during: heldWhilePublishing,
    setsDuring: [],
    after: [holder],
    indexes: [{ name: 'shared', holder }],
    bytes: 'the vm state',
  });
});

test('it prunes an expired completed move only after its publication settles', async () => {
  const ctx = await setupTest();

  const source = ctx.peer.source;
  const holder = 'set:move/t1';

  const shared = await source.createSleep('imp-a', { vmstate: 'shared', mem: 'sibling' });
  const unused = await source.createSleep('imp-b', { vmstate: 'pending', mem: 'unused' });

  await source.sets.publishSet({
    name: 'shared',
    repository: 'peer',
    artifactIds: [shared.id],
    holder,
    annotations: {},
  });

  const publish = await source.db.transaction().execute((trx) =>
    queueOperation(
      trx,
      source.sets.definitions[0],
      {
        params: {
          requestId: 'pending',
          name: 'shared',
          repositoryKind: 'peer',
          holder,
          artifactIds: [shared.id],
          annotations: {},
          streamIds: [],
        },
        principal: 'impd',
        targetId: null,
        parentId: null,
        retryKey: null,
        now: source.clock.now(),
      },
      buildTimeSortedIds(),
    ),
  );

  await ctx.peer.readSet();
  await ctx.peer.post('accept');
  await ctx.peer.post('done');

  const held = await source.artifacts.holdArtifact(unused.id, { holder });

  expect(held).toStrictEqual({ kind: 'held' });

  source.clock.advance(8 * 24 * 60 * 60 * 1000 + 1);

  await ctx.peer.tickets.recover();
  await ctx.reconcile();

  const before = await ctx.readRecord();

  const heldDuringPublish = await runSql(
    source.db,
    'SELECT artifact_id FROM artifact_holders WHERE holder=? ORDER BY artifact_id',
    [holder],
  );

  await source.runner.run(publish.operationId);

  const published = await readOperation(source.db, publish.operationId);

  expect(published?.state).toBe('succeeded');

  await ctx.reconcile();

  const record = await ctx.readRecord();

  const after = await runSql(source.db, 'SELECT artifact_id FROM artifact_holders WHERE holder=?', [
    holder,
  ]);

  const indexes = await runSql(source.db, 'SELECT name FROM set_indexes');

  expect({ before, heldDuringPublish, record, after, indexes }).toStrictEqual({
    before: {
      tickets: [{ id: 't1' }],
      outcomes: [{ ticket_id: 't1' }],
      reads: [{ ticket_id: 't1' }],
    },
    heldDuringPublish: [ctx.sleep.id, shared.id, unused.id]
      .toSorted()
      .map((id) => ({ artifact_id: id })),
    record: { tickets: [], outcomes: [], reads: [] },
    after: [{ artifact_id: shared.id }],
    indexes: [{ name: 'shared' }],
  });
});
