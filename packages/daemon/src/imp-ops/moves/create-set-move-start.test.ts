import { expect, test } from 'bun:test';
import { readOperationsOfKind } from '@impz/durable';
import { waitFor } from '@zgeoff/testing';
import { readImpByName } from '../../platform/db/list-imps';
import { listMoveTickets } from '../../platform/db/read-move-ticket';
import { readOpenSendTicket } from '../../platform/db/read-send-ticket';
import { createUbuntuImage, setupMoveHosts } from '../../test-utils/imp-ops/create-move-hosts';
import type { MoveHostsOptions } from '../../test-utils/imp-ops/create-move-hosts';
import { runSql } from '../../test-utils/platform/run-sql';
import { runArtifactRetention } from '../../test-utils/vm/run-artifact-retention';
import { createSetMoveStart } from './create-set-move-start';

async function setupTest(options: Readonly<MoveHostsOptions> = {}) {
  const hosts = await setupMoveHosts({
    ...options,
    target: { env: { IMP_MOVE_SETS: 'true' }, ...options.target },
  });

  await createUbuntuImage(hosts.source);
  await createUbuntuImage(hosts.target);

  return {
    ...hosts,
    createImp: (name: string) => hosts.sourceApp.client.imps.create({ name, image: 'ubuntu' }),
    startMove: (name: string, to?: string) =>
      hosts.source.moves.start({
        target: { kind: 'name', name },
        to: to ?? hosts.targetIssuer,
      }),
    readImp: (name: string) => readImpByName(hosts.source.db, name),
    readSets: () => runSql(hosts.source.db, 'SELECT name, holder FROM set_indexes'),
    readSourceDisks: () =>
      runSql(hosts.source.db, "SELECT id FROM artifacts WHERE kind = 'move-disk'"),
    readSendTicket: (impId: string) => readOpenSendTicket(hosts.source.db, impId),
    readReceived: () => listMoveTickets(hosts.target.db),
  };
}

test('it starts a move of a stopped imp: the imp is sending, its disk is published as the set, and both hosts hold the ticket', async () => {
  const ctx = await setupTest();
  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const started = await ctx.startMove('dev');
  const imp = await ctx.readImp('dev');
  const sets = await ctx.readSets();
  const sent = await ctx.readSendTicket(created.id);
  const received = await ctx.readReceived();

  expect({
    started,
    moveState: imp?.moveState,
    sets,
    sent: { id: sent?.id, issuer: sent?.peer_issuer, set: sent?.set_name },
    received: received.map((row) => ({ id: row.id, kind: row.kind, name: row.name })),
  }).toStrictEqual({
    started: { ticketId: expect.any(String), phase: 'open' },
    moveState: 'sending',
    sets: [{ name: `move/${started.ticketId}`, holder: `set:move/${started.ticketId}` }],
    sent: { id: started.ticketId, issuer: ctx.targetIssuer, set: `move/${started.ticketId}` },
    received: [{ id: started.ticketId, kind: 'set', name: 'dev' }],
  });
});

test('it stops a running imp before it marks it sending', async () => {
  const ctx = await setupTest();

  await ctx.createImp('dev');
  await ctx.startMove('dev');

  const imp = await ctx.readImp('dev');

  expect({ state: imp?.state, moveState: imp?.moveState }).toStrictEqual({
    state: 'stopped',
    moveState: 'sending',
  });
});

test('it refuses a start to a host that takes no moves over sets, and leaves the imp as it was', async () => {
  const ctx = await setupTest({ target: { env: { IMP_MOVE_SETS: 'false' } } });

  await ctx.createImp('dev');
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const starting = ctx.startMove('dev');

  expect(starting).rejects.toThrow('has IMP_MOVE_SETS off');

  await Promise.allSettled([starting]);

  const imp = await ctx.readImp('dev');
  const sets = await ctx.readSets();
  const disks = await ctx.readSourceDisks();
  const tickets = await ctx.readReceived();

  expect({ moveState: imp?.moveState, state: imp?.state, sets, disks, tickets }).toStrictEqual({
    moveState: null,
    state: 'stopped',
    sets: [],
    disks: [],
    tickets: [],
  });
});

test('it refuses a start to a host this host does not trust', async () => {
  const ctx = await setupTest();

  await ctx.createImp('dev');

  const starting = ctx.startMove('dev', 'host:unknown');

  expect(starting).rejects.toThrow('not a trusted host');

  await Promise.allSettled([starting]);

  const imp = await ctx.readImp('dev');

  expect({ moveState: imp?.moveState, state: imp?.state }).toStrictEqual({
    moveState: null,
    state: 'running',
  });
});

test('it refuses a start of an imp that has a move under way, and leaves that move as it was', async () => {
  const ctx = await setupTest();
  const created = await ctx.createImp('dev');
  const first = await ctx.startMove('dev');

  const second = ctx.startMove('dev');

  expect(second).rejects.toThrow('moving between hosts');

  await Promise.allSettled([second]);

  const sent = await ctx.readSendTicket(created.id);

  expect(sent?.id).toBe(first.ticketId);
});

test('it undoes a start whose ticket the receiver would stop waiting on too soon, and leaves the imp stopped with no set', async () => {
  const ctx = await setupTest();
  const created = await ctx.createImp('dev');

  // the sender's clock runs 21 min ahead of the receiver's, which leaves 9 of the 30 min
  ctx.source.advance(21 * 60 * 1000);

  const starting = ctx.startMove('dev');

  expect(starting).rejects.toThrow('stop waiting');

  await Promise.allSettled([starting]);

  await runArtifactRetention(ctx.source);

  const imp = await ctx.readImp('dev');
  const sets = await ctx.readSets();
  const disks = await ctx.readSourceDisks();
  const sent = await ctx.readSendTicket(created.id);

  expect({ state: imp?.state, moveState: imp?.moveState, sets, disks, sent }).toStrictEqual({
    state: 'stopped',
    moveState: null,
    sets: [],
    disks: [],
    sent: undefined,
  });
});

test('it leaves an imp that a start is marking to that start when the host recovers its moves', async () => {
  const gate = Promise.withResolvers<void>();

  const ctx = await setupTest({
    hook: async (_request, forward) => {
      await gate.promise;

      return forward();
    },
  });

  await ctx.createImp('dev');

  const starting = ctx.startMove('dev');

  await waitFor(async () => {
    const imp = await ctx.readImp('dev');

    expect(imp?.moveState).toBe('sending');
  });

  await ctx.source.moves.recover();
  await ctx.source.moves.waitForRecovery();

  const during = await ctx.readImp('dev');

  gate.resolve();

  await starting;

  expect(during?.moveState).toBe('sending');
});

test('it leaves the imp sending and the set published when every undo runs after the ticket is recorded', async () => {
  const ctx = await setupTest();
  const created = await ctx.createImp('dev');
  const started = await ctx.startMove('dev');
  const [operation] = await readOperationsOfKind(ctx.source.db, 'move-start');

  const released: string[] = [];

  const moveStart = createSetMoveStart({
    db: ctx.source.db,
    artifacts: {
      createArtifact: () => Promise.reject(new Error('an undo creates nothing')),
      releaseArtifact: (id) => {
        released.push(id);

        return Promise.resolve();
      },
    },
    sets: {
      publishSet: () => Promise.reject(new Error('an undo publishes nothing')),
      releaseSet: (name) => {
        released.push(name);

        return Promise.resolve();
      },
    },
    readParts: () => {
      throw new Error('an undo needs no part of the composition root');
    },
  });

  for (const step of moveStart.definition.steps.toReversed()) {
    await step.undo?.({
      operationId: operation?.id ?? '',
      targetId: created.id,
      params: { requestId: 'r', impId: created.id, issuer: ctx.targetIssuer },
      undoRecord: null,
    });
  }

  const imp = await ctx.readImp('dev');
  const sets = await ctx.readSets();

  expect({ released, moveState: imp?.moveState, sets }).toStrictEqual({
    released: [],
    moveState: 'sending',
    sets: [{ name: `move/${started.ticketId}`, holder: `set:move/${started.ticketId}` }],
  });
});
