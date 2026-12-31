import { expect, mock, test } from 'bun:test';
import { ignoreRejection } from '@zgeoff/std';
import fc from 'fast-check';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import { buildTicketHeader } from '../../features/moves/peers/build-ticket-header';
import { ARTIFACT_PUBLISH_KIND } from '../../features/moves/sets/constants';
import { createImp, readImpById } from '../../platform/db/list-imps';
import { readSendTicket } from '../../platform/db/read-send-ticket';
import { writeSendOutcome } from '../../platform/db/write-send-outcome';
import { createSecret } from '../../services/secrets-and-grants/storage/upsert-secret';
import { createSetPeer } from '../../test-utils/imp-ops/create-set-peer';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { buildStubLiveGuard } from '../../test-utils/platform/build-stub-live-guard';
import { runSql } from '../../test-utils/platform/run-sql';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { seedOperation } from '../../test-utils/platform/seed-operation';
import { revokeGrant } from '../../test-utils/secrets/revoke-grant';
import { seedGrant } from '../../test-utils/secrets/seed-grant';
import { readArtifactHolders } from '../../test-utils/vm/read-artifact-holders';
import { readPartDigest } from '../../test-utils/vm/read-part-digest';
import { MoveRequestError } from './move-request-error';
import { readSendProgress } from './read-send-progress';

async function setupTest() {
  const peer = await createSetPeer();
  const published = await peer.publishSleep();

  const requireChecked = () =>
    peer.tickets.calls.requireTicket(
      new Request('http://sender.test/move/send/ask', { headers: buildTicketHeader(peer.ticket) }),
    );

  return {
    peer,
    memDigest: `sha256:${published.memHex}`,
    sleep: published.sleep,
    annotations: published.annotations,
    requireChecked,
    readTicket: () => readSendTicket(peer.source.db, 't1'),
    readImp: () => readImpById(peer.source.db, peer.impId),
    readSets: () => runSql(peer.source.db, 'SELECT name FROM set_indexes'),
    readOutcomes: () => runSql(peer.source.db, 'SELECT outcome FROM move_send_outcomes'),
    readReads: () => runSql(peer.source.db, 'SELECT digest FROM move_send_reads ORDER BY digest'),

    // makes the write that the name gives fail, as a kill at that write would
    kill: (at: 'committed' | 'imp-removal' | 'done-mark') =>
      runSql(
        peer.source.db,
        {
          committed: `CREATE TRIGGER kill_at_committed BEFORE UPDATE OF phase ON move_send_tickets
            WHEN NEW.phase = 'committed' BEGIN SELECT RAISE(ABORT, 'killed'); END`,
          'imp-removal': `CREATE TRIGGER kill_at_imp_removal BEFORE DELETE ON imps
            BEGIN SELECT RAISE(ABORT, 'killed'); END`,
          'done-mark': `CREATE TRIGGER kill_at_done_mark BEFORE UPDATE OF done_at ON move_send_tickets
            BEGIN SELECT RAISE(ABORT, 'killed'); END`,
        }[at],
      ),
    revive: (name: string) => runSql(peer.source.db, `DROP TRIGGER ${name}`),

    // the calls that follow an accept, each with its own arguments
    runAfterAccept: {
      ask: async () => {
        const checked = await requireChecked();

        return peer.tickets.calls.ask(checked);
      },
      done: async () => {
        const checked = await requireChecked();

        return peer.tickets.calls.done(checked);
      },
      expire: () => peer.tickets.expire(),
      removeFinished: () => peer.tickets.removeFinished(),
    },
  };
}

test('it aborts a prior-format offer whose grant was removed before accept', async () => {
  const peer = await createSetPeer();

  await createSecret(peer.source.db, {
    name: 'registry',
    kind: 'static',
    rules: [],
    valueFile: 'registry-value',
  });

  const filter = { methods: ['GET', 'HEAD'] };

  await peer.publishSleep({
    filteredGrants: [{ secret: 'registry', filter }],
    beforeClaim: () => seedGrant(peer.source, 'imp-a', 'registry', { filter }),
  });

  await peer.readSet();

  await revokeGrant(peer.source, 'imp-a', 'registry');

  const answer = await peer.post('accept');
  const ticket = await readSendTicket(peer.source.db, 't1');
  const imp = await readImpById(peer.source.db, peer.impId);

  expect(answer).toMatchObject({ status: 200, body: { outcome: 'aborted' } });
  expect(ticket?.outcome).toBe('aborted');
  expect(imp?.moveState).toBeNull();
});

test.each([
  { name: 'narrower', filter: { methods: ['GET'] }, outcome: 'aborted' },
  { name: 'equivalent', filter: { methods: ['HEAD', 'GET'] }, outcome: 'moved' },
  { name: 'wider', filter: null, outcome: 'moved' },
])('it checks a prior-format offer against a grant that is $name at accept', async (row) => {
  const peer = await createSetPeer();

  await createSecret(peer.source.db, {
    name: 'registry',
    kind: 'static',
    rules: [],
    valueFile: 'registry-value',
  });

  await peer.publishSleep({
    filteredGrants: [{ secret: 'registry', filter: { methods: ['GET', 'HEAD'] } }],
    beforeClaim: () => seedGrant(peer.source, 'imp-a', 'registry', { filter: row.filter }),
  });

  await peer.readSet();

  const answer = await peer.post('accept');
  const ticket = await readSendTicket(peer.source.db, 't1');
  const imp = await readImpById(peer.source.db, peer.impId);

  const expectedMark = row.outcome === 'moved' ? 'moved' : null;

  expect(answer).toMatchObject({ status: 200, body: { outcome: row.outcome } });
  expect(ticket?.outcome).toBe(row.outcome);
  expect(imp?.moveState).toBe(expectedMark);
});

test('it repeats a signed abort on a second accept after revocation', async () => {
  const peer = await createSetPeer();

  await createSecret(peer.source.db, {
    name: 'registry',
    kind: 'static',
    rules: [],
    valueFile: 'registry-value',
  });

  await peer.publishSleep({
    filteredGrants: [{ secret: 'registry', filter: { methods: ['GET'] } }],
    beforeClaim: () => seedGrant(peer.source, 'imp-a', 'registry'),
  });

  await peer.readSet();

  await revokeGrant(peer.source, 'imp-a', 'registry');

  const first = await peer.post('accept');
  const second = await peer.post('accept');
  const decisions = await runSql(peer.source.db, 'SELECT outcome FROM move_send_outcomes');

  expect(first).toStrictEqual({ status: 200, body: { outcome: 'aborted', phase: 'fetched' } });
  expect(second).toStrictEqual(first);
  expect(decisions).toStrictEqual([{ outcome: 'aborted' }]);
});

test('it removes the wrong-holder index without releasing the other holder', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();
  await ctx.peer.source.artifacts.holdArtifact(ctx.sleep.id, { holder: 'pin:other' });

  await runSql(ctx.peer.source.db, "UPDATE set_indexes SET holder='pin:other'");

  const answer = await ctx.peer.post('accept');
  const sets = await ctx.readSets();

  const holds = await runSql(
    ctx.peer.source.db,
    "SELECT holder FROM artifact_holders WHERE artifact_id=? AND holder IN ('pin:other','set:move/t1')",
    [ctx.sleep.id],
  );

  expect(answer).toMatchObject({ status: 200, body: { outcome: 'aborted' } });
  expect(sets).toStrictEqual([]);
  expect(holds).toStrictEqual([{ holder: 'pin:other' }]);
});

test.each(['abort', 'prune'])('it protects an unfinished publication during %s', async (stage) => {
  const ctx = await setupTest();

  const db = ctx.peer.source.db;
  const holder = 'set:move/t1' as const;

  const shared = await ctx.peer.source.createSleep('imp-a', {
    vmstate: 'pending',
    mem: 'other bytes',
  });

  if (stage === 'prune') {
    await ctx.peer.post('abort');
  }

  await seedOperation(db, {
    kind: ARTIFACT_PUBLISH_KIND,
    params: { name: 'pending', holder, artifactIds: [shared.id] },
    targetId: null,
    state: 'queued',
    nowMs: ctx.peer.source.clock.now(),
  });

  await ctx.peer.source.artifacts.holdArtifact(shared.id, { holder });

  if (stage === 'prune') {
    ctx.peer.source.clock.advance(8 * 24 * 60 * 60 * 1000 + 1);

    await ctx.peer.tickets.removeFinished();
  } else {
    await ctx.peer.post('abort');
  }

  const ticket = await ctx.readTicket();

  const holds = await runSql(
    db,
    'SELECT holder FROM artifact_holders WHERE artifact_id=? AND holder=?',
    [shared.id, holder],
  );

  expect(ticket?.outcome).toBe('aborted');
  expect(holds).toStrictEqual([{ holder }]);
});

test('it reclaims an aborted ticket’s unused holds at startup while keeping a sibling set', async () => {
  const ctx = await setupTest();

  const db = ctx.peer.source.db;
  const holder = 'set:move/t1';

  const shared = await ctx.peer.source.createSleep('imp-a', { vmstate: 'shared', mem: 'other' });

  await ctx.peer.source.sets.publishSet({
    name: 'shared',
    repository: 'peer',
    artifactIds: [shared.id],
    holder,
    annotations: {},
  });

  const publication = await ctx.peer.source.runner.start(ctx.peer.source.sets.definitions[0], {
    params: {
      requestId: 'pending',
      name: 'pending',
      repositoryKind: 'peer',
      holder,
      artifactIds: [ctx.sleep.id],
      annotations: {},
      streamIds: [],
    },
    principal: 'impd',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await ctx.peer.post('abort');
  await ctx.peer.tickets.recover();

  const before = await runSql(
    db,
    'SELECT artifact_id FROM artifact_holders WHERE holder=? ORDER BY artifact_id',
    [holder],
  );

  await ctx.peer.source.runner.cancel(publication.operationId);
  await ctx.peer.source.runner.run(publication.operationId);
  await ctx.peer.tickets.recover();

  const ticket = await ctx.readTicket();

  const holds = await runSql(db, 'SELECT artifact_id FROM artifact_holders WHERE holder=?', [
    holder,
  ]);

  const sets = await ctx.readSets();

  expect({ outcome: ticket?.outcome, before, holds, sets }).toStrictEqual({
    outcome: 'aborted',
    before: [ctx.sleep.id, shared.id].toSorted().map((id) => ({ artifact_id: id })),
    holds: [{ artifact_id: shared.id }],
    sets: [{ name: 'shared' }],
  });
});

test.each([
  { name: 'missing set', change: 'DELETE FROM set_indexes' },
  { name: 'invalid index', change: "UPDATE set_indexes SET index_json='{}'" },
  { name: 'wrong holder', change: "UPDATE set_indexes SET holder='pin:other'" },
  { name: 'unknown digest', change: 'DELETE FROM move_send_reads' },
])('it records one abort for a fetched offer with $name', async (row) => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  await runSql(ctx.peer.source.db, row.change);

  const answer = await ctx.peer.post('accept');

  expect(answer).toStrictEqual({ status: 200, body: { outcome: 'aborted', phase: 'fetched' } });

  const outcomes = await ctx.readOutcomes();
  const imp = await ctx.readImp();

  expect(outcomes).toStrictEqual([{ outcome: 'aborted' }]);
  expect(imp?.moveState).toBeNull();
});

test.each([
  { name: 'missing', header: undefined },
  { name: 'invalid', header: '{' },
])('it aborts a fetched set with a $name move header', async (row) => {
  const ctx = await setupTest();

  const annotations: Record<string, string> = {};

  if (row.header !== undefined) {
    annotations['dev.impz.move.header'] = row.header;
  }

  await ctx.peer.source.sets.publishSet({
    name: 'move/t1',
    repository: 'peer',
    artifactIds: [ctx.sleep.id],
    holder: 'set:move/t1',
    annotations,
  });

  await ctx.peer.readSet();

  const answer = await ctx.peer.post('accept');
  const outcomes = await ctx.readOutcomes();

  expect(answer).toStrictEqual({ status: 200, body: { outcome: 'aborted', phase: 'fetched' } });
  expect(outcomes).toStrictEqual([{ outcome: 'aborted' }]);
});

test('it aborts when the sender served two different offers for one ticket', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  await ctx.peer.source.sets.publishSet({
    name: 'move/t1',
    repository: 'peer',
    artifactIds: [ctx.sleep.id],
    holder: 'set:move/t1',
    annotations: { ...ctx.annotations, 'test.revision': 'second' },
  });

  await ctx.peer.readSet();

  const answer = await ctx.peer.post('accept');
  const outcomes = await ctx.readOutcomes();

  expect(answer).toStrictEqual({ status: 200, body: { outcome: 'aborted', phase: 'fetched' } });
  expect(outcomes).toStrictEqual([{ outcome: 'aborted' }]);
});

test.each([
  {
    name: 'missing index read',
    change: 'DELETE FROM move_send_reads WHERE digest IN (SELECT digest FROM set_indexes)',
  },
  { name: 'unreadable part metadata', change: "UPDATE artifacts SET part_digests='{}'" },
])('it aborts an open ticket after a fetch with skipped parts and $name', async (row) => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  await runSql(ctx.peer.source.db, 'DELETE FROM move_send_reads');
  await runSql(ctx.peer.source.db, "UPDATE move_send_tickets SET phase='open'");

  await ctx.peer.readSet();

  const ticket = await ctx.readTicket();

  await runSql(ctx.peer.source.db, row.change);

  const answer = await ctx.peer.post('accept');
  const outcomes = await ctx.readOutcomes();
  const imp = await ctx.readImp();

  expect(ticket?.phase).toBe('open');
  expect(answer).toStrictEqual({ status: 200, body: { outcome: 'aborted', phase: 'open' } });
  expect(outcomes).toStrictEqual([{ outcome: 'aborted' }]);
  expect(imp?.moveState).toBeNull();
});

test.each([
  { name: 'missing', change: 'DELETE FROM set_indexes' },
  { name: 'damaged', change: "UPDATE set_indexes SET index_json='{}'" },
  {
    name: 'wrong digest',
    change: "UPDATE set_indexes SET digest='sha256:'||lower(hex(zeroblob(32)))",
  },
])('it releases only the ticket holder after aborting a $name index', async (row) => {
  const ctx = await setupTest();

  await ctx.peer.readSet();
  await ctx.peer.source.artifacts.holdArtifact(ctx.sleep.id, { holder: 'pin:keep' });

  await runSql(ctx.peer.source.db, row.change);

  const answer = await ctx.peer.post('accept');

  const holds = await runSql(
    ctx.peer.source.db,
    "SELECT holder FROM artifact_holders WHERE artifact_id=? AND holder IN ('set:move/t1','pin:keep')",
    [ctx.sleep.id],
  );

  expect(answer).toMatchObject({ status: 200, body: { outcome: 'aborted' } });
  expect(holds).toStrictEqual([{ holder: 'pin:keep' }]);
});

test('it preserves an artifact held by another index sharing the ticket holder', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  await ctx.peer.source.sets.publishSet({
    name: 'shared',
    repository: 'peer',
    artifactIds: [ctx.sleep.id],
    holder: 'set:move/t1',
    annotations: {},
  });

  await runSql(ctx.peer.source.db, "DELETE FROM set_indexes WHERE name='move/t1'");

  const answer = await ctx.peer.post('accept');

  const holds = await runSql(
    ctx.peer.source.db,
    "SELECT holder FROM artifact_holders WHERE artifact_id=? AND holder='set:move/t1'",
    [ctx.sleep.id],
  );

  expect(answer).toMatchObject({ status: 200, body: { outcome: 'aborted' } });
  expect(holds).toStrictEqual([{ holder: 'set:move/t1' }]);
});

test.each([
  {
    name: 'unreadable schema',
    damage: "UPDATE set_indexes SET index_json='{}' WHERE name='shared'",
  },
  {
    name: 'unverified digest',
    damage: "UPDATE set_indexes SET digest='sha256:'||lower(hex(zeroblob(32))) WHERE name='shared'",
  },
])('it reconciles an aborted holder after repairing a sibling with $name', async (row) => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  const db = ctx.peer.source.db;

  const shared = await ctx.peer.source.createSleep('imp-a', { vmstate: 'shared', mem: 'other' });

  await ctx.peer.source.sets.publishSet({
    name: 'shared',
    repository: 'peer',
    artifactIds: [shared.id],
    holder: 'set:move/t1',
    annotations: {},
  });

  const saved = await db
    .selectFrom('set_indexes')
    .select(['index_json', 'digest'])
    .where('name', '=', 'shared')
    .executeTakeFirstOrThrow();

  await runSql(db, row.damage);
  await runSql(db, "DELETE FROM set_indexes WHERE name='move/t1'");

  await ctx.peer.post('accept');

  ctx.peer.source.clock.advance(8 * 24 * 60 * 60 * 1000 + 1);

  const first = await ctx.peer.tickets.removeFinished();
  const pending = await ctx.readTicket();

  const held = await runSql(
    db,
    "SELECT artifact_id FROM artifact_holders WHERE holder='set:move/t1'",
  );

  await db.updateTable('set_indexes').set(saved).where('name', '=', 'shared').execute();

  const removed = await ctx.peer.tickets.removeFinished();

  const left = await runSql(
    db,
    "SELECT artifact_id FROM artifact_holders WHERE holder='set:move/t1'",
  );

  expect(first).toBe(0);
  expect(pending?.outcome).toBe('aborted');
  expect(held).toHaveLength(2);
  expect(held).toContainEqual({ artifact_id: ctx.sleep.id });
  expect(held).toContainEqual({ artifact_id: shared.id });
  expect(removed).toBe(1);
  expect(left).toStrictEqual([{ artifact_id: shared.id }]);
});

test('it records an abort when the index disappears while a fetch is still open', async () => {
  const ctx = await setupTest();

  await runSql(ctx.peer.source.db, 'DELETE FROM set_indexes');

  const answer = await ctx.peer.post('accept');

  expect(answer).toStrictEqual({ status: 200, body: { outcome: 'aborted', phase: 'open' } });

  const outcomes = await ctx.readOutcomes();
  const imp = await ctx.readImp();

  expect(outcomes).toStrictEqual([{ outcome: 'aborted' }]);
  expect(imp?.moveState).toBeNull();
});

test('it writes one outcome when two accepts arrive at once', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  const checked = await ctx.requireChecked();

  const answers = await Promise.all([
    ctx.peer.tickets.calls.accept(checked),
    ctx.peer.tickets.calls.accept(checked),
  ]);

  const outcomes = await ctx.readOutcomes();

  expect({ answers, outcomes }).toStrictEqual({
    answers: [
      { outcome: 'moved', phase: 'committed' },
      { outcome: 'moved', phase: 'committed' },
    ],
    outcomes: [{ outcome: 'moved' }],
  });
});

test('it answers an accept after an abort with aborted and leaves the imp free', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  const checked = await ctx.requireChecked();

  await ctx.peer.tickets.calls.abort(checked);

  const answer = await ctx.peer.tickets.calls.accept(checked);
  const imp = await ctx.readImp();

  expect({ answer, moveState: imp?.moveState }).toStrictEqual({
    answer: { outcome: 'aborted', phase: 'fetched' },
    moveState: null,
  });
});

test('it answers an abort after an accept with moved and keeps the set and the moved imp', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  const checked = await ctx.requireChecked();

  await ctx.peer.tickets.calls.accept(checked);

  const answer = await ctx.peer.tickets.calls.abort(checked);
  const imp = await ctx.readImp();
  const sets = await ctx.readSets();

  expect({ answer, moveState: imp?.moveState, sets }).toStrictEqual({
    answer: { outcome: 'moved', phase: 'committed' },
    moveState: 'moved',
    sets: [{ name: 'move/t1' }],
  });
});

test('it accepts after a read that skipped the parts of an artifact the receiver holds', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  // the sender forgets the first read, so the second read starts from an open ticket
  await runSql(ctx.peer.source.db, 'DELETE FROM move_send_reads');
  await runSql(ctx.peer.source.db, "UPDATE move_send_tickets SET phase = 'open'");

  await ctx.peer.readSet();

  const read = await ctx.readTicket();
  const accepted = await ctx.peer.post('accept');

  expect({ readPhase: read?.phase, accepted }).toStrictEqual({
    readPhase: 'open',
    accepted: { status: 200, body: { outcome: 'moved', phase: 'committed' } },
  });
});

test.each([
  { held: 'first', heldIndex: 0 },
  { held: 'second', heldIndex: 1 },
])(
  'it accepts after a read that skipped an artifact whose part digest the other artifact shares, with the $held held',
  async (row) => {
    const ctx = await setupTest();

    // both sleeps share the vmstate part and differ in the mem part
    const first = ctx.sleep;

    const second = await ctx.peer.source.createSleep('imp-a', {
      vmstate: 'the vm state',
      mem: 'other memory',
    });

    await ctx.peer.source.sets.publishSet({
      name: 'move/t1',
      repository: 'peer',
      artifactIds: [first.id, second.id],
      holder: 'set:move/t1',
      annotations: ctx.annotations,
    });

    const mems = [
      await readPartDigest(ctx.peer.source.db, first.id, 'mem'),
      await readPartDigest(ctx.peer.source.db, second.id, 'mem'),
    ];

    const unread = new Set(mems.filter((_, index) => index === row.heldIndex));

    const ticket = await ctx.readTicket();

    invariant(ticket !== undefined, 'the ticket exists');

    const progress = await readSendProgress(ctx.peer.source.db, ticket);

    const reads = [...(progress?.closure.keys() ?? [])].filter((digest) => !unread.has(digest));

    await runSql(ctx.peer.source.db, 'DELETE FROM move_send_reads');
    await runSql(ctx.peer.source.db, "UPDATE move_send_tickets SET phase = 'open'");

    for (const digest of reads) {
      await runSql(
        ctx.peer.source.db,
        'INSERT INTO move_send_reads (ticket_id, digest) VALUES (?, ?)',
        ['t1', digest],
      );
    }

    const accepted = await ctx.peer.post('accept');

    expect(accepted).toStrictEqual({
      status: 200,
      body: { outcome: 'moved', phase: 'committed' },
    });
  },
);

test('it refuses an accept after a read that stopped inside the parts of an artifact', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  await runSql(ctx.peer.source.db, "UPDATE move_send_tickets SET phase = 'open'");
  await runSql(ctx.peer.source.db, 'DELETE FROM move_send_reads WHERE digest = ?', [ctx.memDigest]);

  const accepted = await ctx.peer.post('accept');

  expect(accepted).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
});

test('it answers an accept with aborted when the imp no longer carries its sending mark', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  const checked = await ctx.requireChecked();

  await updateImpMove(ctx.peer.source.db, ctx.peer.impId, null);

  const answer = await ctx.peer.tickets.calls.accept(checked);
  const outcomes = await ctx.readOutcomes();

  expect({ answer, outcomes }).toStrictEqual({
    answer: { outcome: 'aborted', phase: 'fetched' },
    outcomes: [{ outcome: 'aborted' }],
  });
});

test('it refuses a ticket that does not exist with the no-such-ticket reason', async () => {
  const ctx = await setupTest();

  const checking = ctx.peer.tickets.calls.requireTicket(
    new Request('http://sender.test/move/send/ask', { headers: buildTicketHeader('t9.secret') }),
  );

  await expect(checking).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
    data: { reason: 'no-such-ticket' },
  });
});

test('it refuses a ticket with a wrong secret without the no-such-ticket reason', async () => {
  const ctx = await setupTest();

  const checking = ctx.peer.tickets.calls.requireTicket(
    new Request('http://sender.test/move/send/ask', { headers: buildTicketHeader('t1.wrong') }),
  );

  await expect(checking).rejects.toMatchObject({ code: 'UNAUTHORIZED', data: undefined });
});

test('it refuses an accept before the receiver has fetched the set', async () => {
  const ctx = await setupTest();
  const checked = await ctx.requireChecked();

  const accepting = ctx.peer.tickets.calls.accept(checked);

  await expect(accepting).rejects.toMatchObject({ code: 'CONFLICT' });
});

test('it leaves the ticket accepted when a kill lands between the two writes of an accept', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  const checked = await ctx.requireChecked();

  await ctx.kill('committed');

  const accepting = ctx.peer.tickets.calls.accept(checked);

  await expect(accepting).rejects.toThrow();

  const ticket = await ctx.readTicket();

  expect({ phase: ticket?.phase, outcome: ticket?.outcome }).toStrictEqual({
    phase: 'accepted',
    outcome: 'moved',
  });
});

test('it answers moved to an ask after that kill, and moves the ticket to committed', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  const checked = await ctx.requireChecked();

  await ctx.kill('committed');

  const accepting = ctx.peer.tickets.calls.accept(checked);

  await expect(accepting).rejects.toThrow();

  await ctx.revive('kill_at_committed');

  const answer = await ctx.peer.tickets.calls.ask(checked);
  const ticket = await ctx.readTicket();

  expect({ answer, phase: ticket?.phase }).toStrictEqual({
    answer: { outcome: 'moved', phase: 'committed' },
    phase: 'committed',
  });
});

test('it finishes a done that a kill cut after its mark, and still answers ask with moved', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  const checked = await ctx.requireChecked();

  await ctx.peer.tickets.calls.accept(checked);
  await ctx.kill('imp-removal');

  const finishing = ctx.peer.tickets.calls.done(checked);

  await expect(finishing).rejects.toThrow();

  await ctx.revive('kill_at_imp_removal');
  await ctx.peer.tickets.recover();

  const asked = await ctx.peer.tickets.calls.ask(checked);
  const ticket = await ctx.readTicket();
  const imp = await ctx.readImp();
  const sets = await ctx.readSets();

  expect({
    asked,
    isMarked: ticket?.done_requested_at !== null,
    isDone: ticket?.done_at !== null,
    imp,
    sets,
  }).toStrictEqual({
    asked: { outcome: 'moved', phase: 'committed' },
    isMarked: true,
    isDone: true,
    imp: undefined,
    sets: [],
  });
});

test.each([
  {
    name: 'an unverified sibling',
    index: 'shared',
    damage: { digest: `sha256:${'0'.repeat(64)}` },
  },
  { name: 'an unreadable sibling', index: 'shared', damage: { index_json: '{}' } },
  { name: 'an unexpected offer holder', index: 'move/t1', damage: { holder: 'pin:other' } },
] as const)('it defers done hold cleanup with $name', async (row) => {
  const ctx = await setupTest();

  const source = ctx.peer.source;
  const holder = 'set:move/t1';

  const shared = await source.createSleep('imp-b', { vmstate: 'shared', mem: 'sibling' });

  await source.artifacts.holdArtifact(ctx.sleep.id, { holder: 'pin:other' });

  await source.sets.publishSet({
    name: 'shared',
    repository: 'peer',
    artifactIds: [shared.id],
    holder,
    annotations: {},
  });

  await ctx.peer.readSet();
  await ctx.peer.post('accept');

  const saved = await source.db
    .selectFrom('set_indexes')
    .select(['index_json', 'digest', 'holder'])
    .where('name', '=', row.index)
    .executeTakeFirstOrThrow();

  await source.db
    .updateTable('set_indexes')
    .set(row.damage)
    .where('name', '=', row.index)
    .execute();

  const done = await ctx.peer.post('done');

  source.clock.advance(8 * 24 * 60 * 60 * 1000 + 1);

  const deferred = await ctx.runAfterAccept.removeFinished();
  const ticket = await ctx.readTicket();
  const heldBefore = await readArtifactHolders(source.db, ctx.sleep.id);
  const sharedBefore = await readArtifactHolders(source.db, shared.id);

  await source.db.updateTable('set_indexes').set(saved).where('name', '=', row.index).execute();

  const pruned = await ctx.runAfterAccept.removeFinished();
  const heldAfter = await readArtifactHolders(source.db, ctx.sleep.id);
  const sharedAfter = await readArtifactHolders(source.db, shared.id);
  const sets = await ctx.readSets();

  expect({
    done,
    deferred,
    doneAt: ticket?.done_at,
    heldBefore,
    sharedBefore,
    pruned,
    heldAfter,
    sharedAfter,
    sets,
  }).toStrictEqual({
    done: { status: 200, body: { outcome: 'moved', phase: 'committed' } },
    deferred: 0,
    doneAt: expect.any(Number),
    heldBefore: ['pin:other', holder],
    sharedBefore: [holder],
    pruned: 1,
    heldAfter: ['pin:other'],
    sharedAfter: [holder],
    sets: [{ name: 'shared' }],
  });
});

test('it finishes a done that a kill cut after the removal, before it was marked done', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  const checked = await ctx.requireChecked();

  await ctx.peer.tickets.calls.accept(checked);
  await ctx.kill('done-mark');

  const finishing = ctx.peer.tickets.calls.done(checked);

  await expect(finishing).rejects.toThrow('killed');

  const cut = await ctx.readTicket();
  const removed = await ctx.readImp();

  expect(removed).toBeUndefined();

  await ctx.revive('kill_at_done_mark');
  await ctx.peer.tickets.recover();

  const ticket = await ctx.readTicket();
  const asked = await ctx.peer.tickets.calls.ask(checked);

  expect({ wasDone: cut?.done_at !== null, isDone: ticket?.done_at !== null, asked }).toStrictEqual(
    { wasDone: false, isDone: true, asked: { outcome: 'moved', phase: 'committed' } },
  );
});

test('it finishes an interrupted done without deleting the imp that returned under the same ID', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  const checked = await ctx.requireChecked();

  await ctx.peer.tickets.calls.accept(checked);
  await ctx.kill('done-mark');

  await expect(ctx.peer.tickets.calls.done(checked)).rejects.toThrow('killed');

  await ctx.revive('kill_at_done_mark');

  const gone = await ctx.readImp();

  expect(gone).toBeUndefined();

  const returned = await createImp(
    ctx.peer.source.db,
    buildMockNewImp({ id: ctx.peer.impId, name: 'back' }),
  );

  await ctx.peer.tickets.recover();

  const kept = await ctx.readImp();
  const ticket = await ctx.readTicket();
  const sets = await ctx.readSets();

  expect(kept).toStrictEqual(returned);
  expect(ticket?.done_at).toBeNumber();
  expect(sets).toBeEmpty();
});

test('it records aborted for a ticket past 24 h, frees its imp and releases its set', async () => {
  const ctx = await setupTest();

  ctx.peer.source.clock.advance(24 * 60 * 60 * 1000 + 1);

  const expired = await ctx.peer.tickets.expire();
  const ticket = await ctx.readTicket();
  const imp = await ctx.readImp();
  const sets = await ctx.readSets();

  expect({ expired, outcome: ticket?.outcome, moveState: imp?.moveState, sets }).toStrictEqual({
    expired: 1,
    outcome: 'aborted',
    moveState: null,
    sets: [],
  });
});

test('it leaves a ticket with an outcome alone when it expires', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  const checked = await ctx.requireChecked();

  await ctx.peer.tickets.calls.accept(checked);

  ctx.peer.source.clock.advance(24 * 60 * 60 * 1000 + 1);

  const expired = await ctx.peer.tickets.expire();
  const ticket = await ctx.readTicket();

  expect({ expired, outcome: ticket?.outcome }).toStrictEqual({ expired: 0, outcome: 'moved' });
});

test('it leaves a read ticket before its expiry alone', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  ctx.peer.source.clock.advance(24 * 60 * 60 * 1000 - 1);

  const expired = await ctx.peer.tickets.expire();

  expect(expired).toBe(0);
});

test('it releases the tailnet name before it answers an accept', async () => {
  const steps: string[] = [];
  const asked = Promise.withResolvers<null>();
  const gate = Promise.withResolvers<void>();

  const peer = await createSetPeer({
    releaseName: async (impId) => {
      steps.push(`release ${impId}`);
      asked.resolve(null);

      await gate.promise;

      steps.push('released');
    },
  });

  await peer.publishSleep();
  await peer.readSet();

  const checked = await peer.tickets.calls.requireTicket(
    new Request('http://sender.test/move/send/accept', { headers: buildTicketHeader(peer.ticket) }),
  );

  const accept = async (): Promise<void> => {
    await peer.tickets.calls.accept(checked);

    steps.push('answered');
  };

  const accepting = accept();

  await asked.promise;

  // the database runs one job at a time, so an accept that did not wait would answer before these
  await peer.source.db.transaction().execute(() => Promise.resolve());
  await peer.source.db.transaction().execute(() => Promise.resolve());

  gate.resolve();

  await accepting;

  expect(steps).toStrictEqual([`release ${peer.impId}`, 'released', 'answered']);
});

test('it releases the tailnet name before it answers an ask, when a kill cut the release of the accept', async () => {
  const cut = Promise.withResolvers<null>();
  const releaseName = mock<(impId: string) => Promise<void>>(() => Promise.resolve());

  const peer = await createSetPeer({ releaseName });

  await peer.publishSleep();
  await peer.readSet();

  // an accept that never gets past its release stands for the killed impd
  releaseName.mockImplementationOnce(() => {
    cut.resolve(null);

    return new Promise(() => {});
  });

  ignoreRejection(peer.post('accept'), 'the cut accept never answers');

  await cut.promise;

  const asked = await peer.post('ask');

  expect({ asked, released: releaseName.mock.calls }).toStrictEqual({
    asked: { status: 200, body: { outcome: 'moved', phase: 'committed' } },
    released: [[peer.impId], [peer.impId]],
  });
});

test('it answers an accept with moved when the tailnet name stays', async () => {
  const peer = await createSetPeer({ releaseName: () => Promise.reject(new Error('no tailnet')) });

  await peer.publishSleep();
  await peer.readSet();

  const accepted = await peer.post('accept');

  expect(accepted).toStrictEqual({ status: 200, body: { outcome: 'moved', phase: 'committed' } });
});

test('it refuses with GONE an accept whose ticket expires before it settles the fetch, and writes no phase', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  await runSql(ctx.peer.source.db, "UPDATE move_send_tickets SET phase = 'open'");

  const checked = await ctx.requireChecked();

  ctx.peer.source.clock.advance(24 * 60 * 60 * 1000);

  const accepting = ctx.peer.tickets.calls.accept(checked);

  await expect(accepting).rejects.toMatchObject({ code: 'GONE' });

  const ticket = await ctx.readTicket();

  expect({ phase: ticket?.phase, outcome: ticket?.outcome }).toStrictEqual({
    phase: 'open',
    outcome: null,
  });
});

test('it refuses with GONE an accept whose fetched ticket expires before the outcome, and writes no outcome', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  const checked = await ctx.requireChecked();

  ctx.peer.source.clock.advance(24 * 60 * 60 * 1000);

  const accepting = ctx.peer.tickets.calls.accept(checked);

  await expect(accepting).rejects.toMatchObject({ code: 'GONE' });

  const ticket = await ctx.readTicket();
  const imp = await ctx.readImp();

  expect({
    phase: ticket?.phase,
    outcome: ticket?.outcome,
    moveState: imp?.moveState,
  }).toStrictEqual({ phase: 'fetched', outcome: null, moveState: 'sending' });
});

test('it reads the clock for an accept once, after it holds the database, and lands every write at that time', async () => {
  const step = { advanceMs: 0 };
  const seen = { readsAtRelease: 0 };

  const peer = await createSetPeer({
    afterTicketClockRead: () => {
      peer.source.clock.advance(step.advanceMs);
    },
    releaseName: () => {
      seen.readsAtRelease = peer.ticketClockReads();

      return Promise.resolve();
    },
  });

  await peer.publishSleep();
  await peer.readSet();

  const checked = await peer.tickets.calls.requireTicket(
    new Request('http://sender.test/move/send/accept', { headers: buildTicketHeader(peer.ticket) }),
  );

  const startMs = peer.source.clock.now();
  const startReads = peer.ticketClockReads();
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();

  const holding = peer.source.db.transaction().execute(async () => {
    entered.resolve();

    await gate.promise;
  });

  await entered.promise;

  // each read of the clock from here on moves it past the ticket's expiry
  step.advanceMs = 24 * 60 * 60 * 1000;

  const accepting = peer.tickets.calls.accept(checked);
  const readsWhileHeld = peer.ticketClockReads() - startReads;

  gate.resolve();

  await holding;

  const answer = await accepting;
  const outcomes = await runSql(peer.source.db, 'SELECT outcome, at_ms FROM move_send_outcomes');
  const imp = await readImpById(peer.source.db, peer.impId);

  expect({
    readsWhileHeld,
    readsInAccept: seen.readsAtRelease - startReads,
    readsWithCommittedStep: peer.ticketClockReads() - startReads,
    answer,
    outcomes,
    moveState: imp?.moveState,
  }).toStrictEqual({
    readsWhileHeld: 0,
    readsInAccept: 1,
    readsWithCommittedStep: 2,
    answer: { outcome: 'moved', phase: 'accepted' },
    outcomes: [{ outcome: 'moved', at_ms: startMs }],
    moveState: 'moved',
  });
});

test.each([{ call: 'accept' as const }, { call: 'abort' as const }])(
  'it refuses with GONE and writes nothing when the ticket expires while $call waits for the database',
  async (row) => {
    const ctx = await setupTest();

    await ctx.peer.readSet();

    const checked = await ctx.requireChecked();

    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();

    const holding = ctx.peer.source.db.transaction().execute(async () => {
      entered.resolve();

      await gate.promise;
    });

    await entered.promise;

    const calling = ctx.peer.tickets.calls[row.call](checked);

    ctx.peer.source.clock.advance(24 * 60 * 60 * 1000);
    gate.resolve();

    await holding;

    await expect(calling).rejects.toMatchObject({ code: 'GONE' });

    const ticket = await ctx.readTicket();
    const imp = await ctx.readImp();
    const sets = await ctx.readSets();

    expect({
      phase: ticket?.phase,
      outcome: ticket?.outcome,
      moveState: imp?.moveState,
      sets,
    }).toStrictEqual({
      phase: 'fetched',
      outcome: null,
      moveState: 'sending',
      sets: [{ name: 'move/t1' }],
    });
  },
);

test("it lands the receiver's abort at the time of its one clock read when the clock passes the expiry after it", async () => {
  const step = { advanceMs: 0 };

  const peer = await createSetPeer({
    afterTicketClockRead: () => {
      peer.source.clock.advance(step.advanceMs);
    },
  });

  await peer.publishSleep();
  await peer.readSet();

  const checked = await peer.tickets.calls.requireTicket(
    new Request('http://sender.test/move/send/abort', { headers: buildTicketHeader(peer.ticket) }),
  );

  const startMs = peer.source.clock.now();
  const startReads = peer.ticketClockReads();

  step.advanceMs = 24 * 60 * 60 * 1000;

  const answer = await peer.tickets.calls.abort(checked);

  const reads = peer.ticketClockReads() - startReads;

  const outcomes = await runSql(peer.source.db, 'SELECT outcome, at_ms FROM move_send_outcomes');
  const imp = await readImpById(peer.source.db, peer.impId);
  const sets = await runSql(peer.source.db, 'SELECT name FROM set_indexes');

  expect({ reads, answer, outcomes, moveState: imp?.moveState, sets }).toStrictEqual({
    reads: 1,
    answer: { outcome: 'aborted', phase: 'fetched' },
    outcomes: [{ outcome: 'aborted', at_ms: startMs }],
    moveState: null,
    sets: [],
  });
});

test('it lands the last read and the fetched phase at the time of its one clock read when the clock passes the expiry after it', async () => {
  const step = { advanceMs: 0 };

  const peer = await createSetPeer({
    afterTicketClockRead: () => {
      peer.source.clock.advance(step.advanceMs);
    },
  });

  const published = await peer.publishSleep();

  await peer.readSet();

  const memDigest = `sha256:${published.memHex}`;

  await runSql(peer.source.db, "UPDATE move_send_tickets SET phase = 'open'");
  await runSql(peer.source.db, 'DELETE FROM move_send_reads WHERE digest = ?', [memDigest]);

  const startReads = peer.ticketClockReads();

  step.advanceMs = 24 * 60 * 60 * 1000;

  await peer.tickets.calls.recordRead('t1', memDigest);

  const reads = peer.ticketClockReads() - startReads;

  const memReads = await runSql(
    peer.source.db,
    'SELECT digest FROM move_send_reads WHERE digest = ?',
    [memDigest],
  );

  const ticket = await readSendTicket(peer.source.db, 't1');

  expect({ reads, memReads, phase: ticket?.phase }).toStrictEqual({
    reads: 1,
    memReads: [{ digest: memDigest }],
    phase: 'fetched',
  });
});

test('it writes no read row when the ticket expires while the last read waits for the database', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  await runSql(ctx.peer.source.db, "UPDATE move_send_tickets SET phase = 'open'");
  await runSql(ctx.peer.source.db, 'DELETE FROM move_send_reads WHERE digest = ?', [ctx.memDigest]);

  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();

  const holding = ctx.peer.source.db.transaction().execute(async () => {
    entered.resolve();

    await gate.promise;
  });

  await entered.promise;

  const recording = ctx.peer.tickets.calls.recordRead('t1', ctx.memDigest);

  ctx.peer.source.clock.advance(24 * 60 * 60 * 1000);
  gate.resolve();

  await holding;
  await recording;

  const memReads = await runSql(
    ctx.peer.source.db,
    'SELECT digest FROM move_send_reads WHERE digest = ?',
    [ctx.memDigest],
  );

  const ticket = await ctx.readTicket();

  expect({ memReads, phase: ticket?.phase }).toStrictEqual({ memReads: [], phase: 'open' });
});

test.each([
  { call: 'ask' as const, reads: 1 },
  { call: 'done' as const, reads: 2 },
  { call: 'expire' as const, reads: 1 },
  { call: 'removeFinished' as const, reads: 1 },
])('it reads the clock once per transaction of $call, $reads in all', async (row) => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  const checked = await ctx.requireChecked();

  await ctx.peer.tickets.calls.accept(checked);

  const startReads = ctx.peer.ticketClockReads();

  await ctx.runAfterAccept[row.call]();

  expect(ctx.peer.ticketClockReads() - startReads).toBe(row.reads);
});

test('it reads the clock once per batch of a prune that takes several batches', async () => {
  const ctx = await setupTest();

  for (let start = 0; start < 501; start += 100) {
    const ids = Array.from(
      { length: Math.min(100, 501 - start) },
      (_, index) => `p${start + index}`,
    );

    await ctx.peer.source.db
      .insertInto('move_send_tickets')
      .values(
        ids.map((id) => ({
          id,
          secret_sha256: `secret-${id}`,
          imp_id: 'imp-other',
          imp_name: 'other',
          imp_project: null,
          peer_issuer: 'issuer',
          set_name: 'set',
          phase: 'open' as const,
          issued_at: 1,
          expires_at: 10,
          done_requested_at: null,
          done_at: null,
        })),
      )
      .execute();

    for (const id of ids) {
      await writeSendOutcome(ctx.peer.source.db, id, 'aborted', { atMs: 5, bound: 'any-time' });
    }
  }

  ctx.peer.source.clock.advance(8 * 24 * 60 * 60 * 1000);

  const startReads = ctx.peer.ticketClockReads();

  const removed = await ctx.peer.tickets.removeFinished();

  expect({ removed, reads: ctx.peer.ticketClockReads() - startReads }).toStrictEqual({
    removed: 501,
    reads: 2,
  });
});

test('it answers moved to a done whose ticket a prune removed before its final transaction', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  const checked = await ctx.requireChecked();

  await ctx.peer.tickets.calls.accept(checked);

  await runSql(
    ctx.peer.source.db,
    `CREATE TRIGGER prune_at_imp_removal AFTER DELETE ON imps
      BEGIN
        DELETE FROM move_send_reads WHERE ticket_id = 't1';
        DELETE FROM move_send_outcomes WHERE ticket_id = 't1';
        DELETE FROM move_send_tickets WHERE id = 't1';
      END`,
  );

  const answer = await ctx.peer.tickets.calls.done(checked);

  expect({ answer, ticket: await ctx.readTicket(), sets: await ctx.readSets() }).toStrictEqual({
    answer: { outcome: 'moved', phase: 'committed' },
    ticket: undefined,
    sets: [],
  });
});

test('it rolls back a done whose final write marks no ticket and keeps its set', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  const checked = await ctx.requireChecked();

  await ctx.peer.tickets.calls.accept(checked);

  await runSql(
    ctx.peer.source.db,
    `CREATE TRIGGER skip_done_mark BEFORE UPDATE OF done_at ON move_send_tickets
      BEGIN SELECT RAISE(IGNORE); END`,
  );

  const finishing = ctx.peer.tickets.calls.done(checked);

  await expect(finishing).rejects.toThrow();

  const ticket = await ctx.readTicket();
  const sets = await ctx.readSets();

  expect({ doneAt: ticket?.done_at, sets }).toStrictEqual({
    doneAt: null,
    sets: [{ name: 'move/t1' }],
  });
});

test('it rolls back a read whose insert writes no row', async () => {
  const ctx = await setupTest();

  await runSql(
    ctx.peer.source.db,
    `CREATE TRIGGER skip_read BEFORE INSERT ON move_send_reads
      BEGIN SELECT RAISE(IGNORE); END`,
  );

  const recording = ctx.peer.tickets.calls.recordRead('t1', ctx.memDigest);

  await expect(recording).rejects.toThrow();
});

test('it records a repeated read once and does not fail', async () => {
  const ctx = await setupTest();

  await ctx.peer.tickets.calls.recordRead('t1', ctx.memDigest);
  await ctx.peer.tickets.calls.recordRead('t1', ctx.memDigest);

  const reads = await ctx.readReads();

  expect(reads).toStrictEqual([{ digest: ctx.memDigest }]);
});

test('it does not count the last read when untrust holds the database first', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  await runSql(ctx.peer.source.db, "UPDATE move_send_tickets SET phase = 'open'");
  await runSql(ctx.peer.source.db, 'DELETE FROM move_send_reads WHERE digest = ?', [ctx.memDigest]);

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const stub = buildStubLiveGuard();

  const untrusting = ctx.peer.untrust('receiver', async (queries) => {
    entered.resolve();

    await release.promise;

    return stub.guard(queries);
  });

  await entered.promise;

  const recording = Promise.allSettled([ctx.peer.tickets.calls.recordRead('t1', ctx.memDigest)]);

  release.resolve();

  await untrusting;

  const [result] = await recording;

  const reads = await runSql(
    ctx.peer.source.db,
    'SELECT digest FROM move_send_reads WHERE digest = ?',
    [ctx.memDigest],
  );

  const ticket = await ctx.readTicket();

  expect({
    result,
    reads,
    phase: ticket?.phase,
  }).toStrictEqual({
    result: { status: 'rejected', reason: expect.objectContaining({ code: 'UNAUTHORIZED' }) },
    reads: [],
    phase: 'open',
  });
});

test('it keeps a ticket open when the delete of its set index writes no row', async () => {
  const ctx = await setupTest();

  await runSql(
    ctx.peer.source.db,
    `CREATE TRIGGER skip_set_delete BEFORE DELETE ON set_indexes
      BEGIN SELECT RAISE(IGNORE); END`,
  );

  ctx.peer.source.clock.advance(24 * 60 * 60 * 1000 + 1);

  const expiring = ctx.peer.tickets.expire();

  await expect(expiring).rejects.toThrow();

  const outcomes = await ctx.readOutcomes();
  const imp = await ctx.readImp();

  expect({ outcomes, moveState: imp?.moveState }).toStrictEqual({
    outcomes: [],
    moveState: 'sending',
  });
});

test('it answers moved at accepted when the ticket expires between the two writes of an accept, and an ask moves it on', async () => {
  const holder: { advance: () => void } = { advance: () => {} };

  const peer = await createSetPeer({
    releaseName: () => {
      holder.advance();

      return Promise.resolve();
    },
  });

  holder.advance = () => {
    peer.source.clock.advance(24 * 60 * 60 * 1000);
  };

  await peer.publishSleep();
  await peer.readSet();

  const accepted = await peer.post('accept');
  const asked = await peer.post('ask');

  expect({ accepted, asked }).toStrictEqual({
    accepted: { status: 200, body: { outcome: 'moved', phase: 'accepted' } },
    asked: { status: 200, body: { outcome: 'moved', phase: 'committed' } },
  });
});

test("it refuses with GONE the receiver's abort when the ticket expires before the outcome, and keeps the send", async () => {
  const ctx = await setupTest();
  const checked = await ctx.requireChecked();

  ctx.peer.source.clock.advance(24 * 60 * 60 * 1000);

  const aborting = ctx.peer.tickets.calls.abort(checked);

  await expect(aborting).rejects.toMatchObject({ code: 'GONE' });

  const outcomes = await ctx.readOutcomes();
  const imp = await ctx.readImp();
  const sets = await ctx.readSets();

  expect({ outcomes, moveState: imp?.moveState, sets }).toStrictEqual({
    outcomes: [],
    moveState: 'sending',
    sets: [{ name: 'move/t1' }],
  });
});

test('it writes no read row for a read that ends once the ticket expired', async () => {
  const ctx = await setupTest();

  ctx.peer.source.clock.advance(24 * 60 * 60 * 1000);

  await ctx.peer.tickets.calls.recordRead('t1', ctx.memDigest);

  const reads = await ctx.readReads();

  expect(reads).toStrictEqual([]);
});

test('it keeps an expired ticket open when a repeated read would complete its fetch', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  await runSql(ctx.peer.source.db, "UPDATE move_send_tickets SET phase = 'open'");

  ctx.peer.source.clock.advance(24 * 60 * 60 * 1000);

  await ctx.peer.tickets.calls.recordRead('t1', ctx.memDigest);

  const ticket = await ctx.readTicket();

  expect(ticket?.phase).toBe('open');
});

test('it keeps every outcome beside a phase that agrees with it, whatever calls arrive while the clock moves on each read', async () => {
  // the phases each outcome allows, from the phase table: `moved` comes with `accepted`, and
  // `aborted` or no outcome leaves the ticket where the receiver's reads put it
  const allowed: Record<string, readonly string[]> = {
    moved: ['accepted', 'committed'],
    aborted: ['open', 'fetched'],
    none: ['open', 'fetched'],
  };

  // a refusal that answers the call, as the receiver or the operator would see it
  const refusals = new Set(['GONE', 'CONFLICT', 'NOT_FOUND', 'UNAUTHORIZED', 'FORBIDDEN']);

  const opArb = fc.oneof(
    { arbitrary: fc.constantFrom('read-set' as const, 'accept' as const), weight: 6 },
    {
      arbitrary: fc.constantFrom(
        'abort' as const,
        'abort-from-api' as const,
        'ask' as const,
        'done' as const,
        'expire' as const,
        'remove-finished' as const,
        'recover' as const,
      ),
      weight: 3,
    },
  );

  await fc.assert(
    fc.asyncProperty(
      fc
        .array(opArb, { minLength: 2, maxLength: 8 })
        .chain((ops) => fc.tuple(fc.constant(ops), fc.noBias(fc.nat({ max: ops.length - 1 })))),
      async ([ops, jumpOp]) => {
        // each read moves the clock 1 ms, and the first read of one call moves it a day, past the
        // ticket's expiry, so a call that read the clock twice would see the ticket expire inside it
        const clock = { op: -1, readsInOp: 0 };

        const peer = await createSetPeer({
          afterTicketClockRead: () => {
            clock.readsInOp += 1;

            const isJump = clock.op === jumpOp && clock.readsInOp === 1;
            const advanceMs = isJump ? 24 * 60 * 60 * 1000 : 1;

            peer.source.clock.advance(advanceMs);
          },
        });

        await peer.publishSleep();

        const published = await readSendTicket(peer.source.db, 't1');

        invariant(published !== undefined, 'the ticket exists');

        const progress = await readSendProgress(peer.source.db, published);

        const closure = [...(progress?.closure.keys() ?? [])];

        const requireChecked = () =>
          peer.tickets.calls.requireTicket(
            new Request('http://sender.test/move/send/ask', {
              headers: buildTicketHeader(peer.ticket),
            }),
          );

        const runOp = (op: (typeof ops)[number]): Promise<unknown> =>
          match(op)
            .with('read-set', async () => {
              for (const digest of closure) {
                await peer.tickets.calls.recordRead('t1', digest);
              }
            })
            .with('accept', 'abort', 'ask', 'done', async (call) => {
              const checked = await requireChecked();

              return peer.tickets.calls[call](checked);
            })
            .with('abort-from-api', async () => {
              const ticket = await readSendTicket(peer.source.db, 't1');

              return ticket === undefined ? null : peer.tickets.abortTicket(ticket, 'any-time');
            })
            .with('expire', () => peer.tickets.expire())
            .with('remove-finished', () => peer.tickets.removeFinished())
            .with('recover', () => peer.tickets.recover())
            .exhaustive();

        for (const [index, op] of ops.entries()) {
          clock.op = index;
          clock.readsInOp = 0;

          try {
            await runOp(op);
          } catch (error) {
            if (!(error instanceof MoveRequestError) || !refusals.has(error.code)) {
              throw error;
            }
          }

          const rows = await peer.source.db
            .selectFrom('move_send_tickets')
            .leftJoin('move_send_outcomes', 'move_send_outcomes.ticket_id', 'move_send_tickets.id')
            .select(['move_send_tickets.phase', 'move_send_outcomes.outcome'])
            .execute();

          expect(rows).toSatisfyAll(
            (row: (typeof rows)[number]) =>
              allowed[row.outcome ?? 'none']?.includes(row.phase) === true,
          );
        }
      },
    ),
    { numRuns: 12 },
  );
});

test('it aborts a ticket that no read began in 30 minutes, and frees its imp', async () => {
  const ctx = await setupTest();

  ctx.peer.source.clock.advance(30 * 60 * 1000 + 1);

  const expired = await ctx.peer.tickets.expire();
  const ticket = await ctx.readTicket();
  const imp = await ctx.readImp();

  expect({ expired, outcome: ticket?.outcome, moveState: imp?.moveState }).toStrictEqual({
    expired: 1,
    outcome: 'aborted',
    moveState: null,
  });
});

test('it leaves an unread ticket alone before its 30 minutes end', async () => {
  const ctx = await setupTest();

  ctx.peer.source.clock.advance(30 * 60 * 1000 - 1);

  const expired = await ctx.peer.tickets.expire();

  expect(expired).toBe(0);
});

test('it leaves a ticket whose index was read and no blob yet alone past 30 minutes', async () => {
  const ctx = await setupTest();

  await ctx.peer
    .connectPeer(ctx.peer.buildPeerTarget(ctx.peer.ticket))
    .readIndex('move/t1', new AbortController().signal);

  ctx.peer.source.clock.advance(30 * 60 * 1000 + 1);

  const expired = await ctx.peer.tickets.expire();

  expect(expired).toBe(0);
});

test('it leaves a ticket that was read alone past 30 minutes', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  ctx.peer.source.clock.advance(30 * 60 * 1000 + 1);

  const expired = await ctx.peer.tickets.expire();

  expect(expired).toBe(0);
});
