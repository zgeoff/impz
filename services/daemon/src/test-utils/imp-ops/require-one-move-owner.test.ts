import { expect, onTestFinished, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { ignoreRejection } from '@zgeoff/std';
import { readImpByName } from '../../platform/db/list-imps';
import { writeMoveTicket } from '../../platform/db/read-move-ticket';
import type { DiskRoom } from '../../platform/process/disk-room';
import { buildOperationKiller } from '../platform/build-operation-killer';
import { runSql } from '../platform/run-sql';
import { buildMockMoveTicketRow } from './build-mock-move-ticket-row';
import { createUbuntuImage, setupMoveHosts } from './create-move-hosts';
import { requireOneMoveOwner } from './require-one-move-owner';

async function setupTest() {
  // once a held move starts, the receiver's accept never reaches the sender before the test ends
  const accept = {
    isHeld: false,
    reached: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
  };

  onTestFinished(() => {
    accept.release.resolve();
  });

  const hosts = await setupMoveHosts({
    source: { env: { IMP_MOVE_SETS: 'true' } },
    target: { env: { IMP_MOVE_SETS: 'true' } },
    receiverHook: async (request, forward) => {
      if (accept.isHeld && new URL(request.url).pathname.endsWith('/accept')) {
        accept.reached.resolve();

        await accept.release.promise;
      }

      return forward(request);
    },
  });

  await createUbuntuImage(hosts.source);
  await createUbuntuImage(hosts.target);

  return {
    ...hosts,
    requireOwner: () => requireOneMoveOwner(hosts.source, hosts.target, 'dev'),

    // a move of a stopped imp that waits at its accept, with the copy staged on the target
    startHeldMove: async () => {
      const image = await hosts.source.images.resolveImage('ubuntu');
      const created = await hosts.source.imps.createImp({ name: 'dev', image, diskMib: 1 });

      await hosts.sourceApp.client.imps.stop({ name: 'dev' });

      accept.isHeld = true;

      ignoreRejection(
        hosts.sourceApp.client.moves.send({ name: 'dev', to: hosts.targetIssuer }),
        'the held accept never answers this move',
      );

      await accept.reached.promise;

      return created;
    },

    // keeps room on the host until the test ends
    holdRoom: (host: Readonly<{ diskBudget: Pick<DiskRoom, 'withRoom'> }>, bytes: number) => {
      const held = Promise.withResolvers<void>();
      const ended = Promise.withResolvers<void>();

      onTestFinished(() => {
        ended.resolve();
      });

      ignoreRejection(
        host.diskBudget.withRoom(bytes, async () => {
          held.resolve();

          await ended.promise;
        }),
        'the test holds the room until it ends',
      );

      return held.promise;
    },
  };
}

test('#requireOneMoveOwner passes for an imp on one host with its files', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.sourceApp.client, { name: 'dev', image: 'ubuntu' });

  await expect(ctx.requireOwner()).resolves.toBeUndefined();
});

test('#requireOneMoveOwner passes for an imp that a move over a set took to the other host', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.images.resolveImage('ubuntu');

  await ctx.source.imps.createImp({ name: 'dev', image, diskMib: 1 });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await expect(ctx.requireOwner()).resolves.toBeUndefined();
});

test('#requireOneMoveOwner refuses an imp that is runnable on both hosts', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.sourceApp.client, { name: 'dev', image: 'ubuntu' });
  await createReadyImp(ctx.targetApp.client, { name: 'dev', image: 'ubuntu' });

  await expect(ctx.requireOwner()).rejects.toThrow('dev is runnable on source and target');
});

test('#requireOneMoveOwner refuses an imp whose files no host has', async () => {
  const ctx = await setupTest();
  const created = await createReadyImp(ctx.sourceApp.client, { name: 'dev', image: 'ubuntu' });

  rmSync(ctx.source.storage.resolveImpPaths(created.id).disk);

  await expect(ctx.requireOwner()).rejects.toThrow('no host has the files of dev');
});

test('#requireOneMoveOwner refuses a ticket that no live operation names', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.sourceApp.client, { name: 'dev', image: 'ubuntu' });

  await writeMoveTicket(
    ctx.target.db,
    buildMockMoveTicketRow({ id: 'stray', kind: 'set', name: 'dev' }),
  );

  await expect(ctx.requireOwner()).rejects.toThrow(
    'target keeps the ticket stray that no live operation names',
  );
});

test('#requireOneMoveOwner refuses a set index that no live send ticket names', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.sourceApp.client, { name: 'dev', image: 'ubuntu' });

  await runSql(
    ctx.source.db,
    "INSERT INTO set_indexes (name, holder, digest, index_json, created_at) VALUES ('move/stray', 'set:move/stray', 'sha256:x', '{}', 0)",
  );

  await expect(ctx.requireOwner()).rejects.toThrow(
    'source keeps the set move/stray that no live send ticket names',
  );
});

test('#requireOneMoveOwner refuses a hold that no set or ticket names', async () => {
  const ctx = await setupTest();
  const created = await createReadyImp(ctx.sourceApp.client, { name: 'dev', image: 'ubuntu' });
  const imp = await readImpByName(ctx.source.db, 'dev');

  await runSql(
    ctx.source.db,
    "INSERT INTO artifact_holders (artifact_id, holder) SELECT id, 'set:move/stray' FROM artifacts LIMIT 1",
  );

  expect(imp?.id).toBe(created.id);

  await expect(ctx.requireOwner()).rejects.toThrow(
    'source keeps the hold set:move/stray that nothing names',
  );
});

test('#requireOneMoveOwner refuses an operation hold that no open operation names', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.sourceApp.client, { name: 'dev', image: 'ubuntu' });

  await runSql(
    ctx.target.db,
    "INSERT INTO artifact_holders (artifact_id, holder) SELECT id, 'operation:gone' FROM artifacts LIMIT 1",
  );

  await expect(ctx.requireOwner()).rejects.toThrow(
    'target keeps the hold operation:gone that nothing names',
  );
});

test('#requireOneMoveOwner reads a host whose operation killer has already stopped it', async () => {
  const ctx = await setupTest();

  const killer = buildOperationKiller({
    stopAt: 1,
    moment: 'before-commit',
    table: 'move_tickets',
  });

  await createReadyImp(ctx.sourceApp.client, { name: 'dev', image: 'ubuntu' });

  const killed = killer.wrap(ctx.source.db);

  // the kill rolls the ticket back, and every later transaction through the killer hangs
  ignoreRejection(
    killed
      .transaction()
      .execute((trx) =>
        writeMoveTicket(trx, buildMockMoveTicketRow({ id: 'cut', kind: 'set', name: 'dev' })),
      ),
    'the killer hangs this call at its cut, and the test reads what is left',
  );

  await killer.stopped;

  const owner = requireOneMoveOwner(
    { db: killed, storage: ctx.source.storage, diskBudget: ctx.source.diskBudget },
    ctx.target,
    'dev',
  );

  await expect(owner).resolves.toBeUndefined();
});

test('#requireOneMoveOwner passes for an operation hold while its operation runs', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.sourceApp.client, { name: 'dev', image: 'ubuntu' });

  await runSql(
    ctx.target.db,
    "INSERT INTO operations (id, kind, principal, params, state, cancel_requested, revision, created_at, started_at) VALUES ('live', 'artifact-fetch', 'test', '{}', 'running', 0, 0, 0, 0)",
  );

  await runSql(
    ctx.target.db,
    "INSERT INTO operation_steps (operation_id, position, name, state) VALUES ('live', 0, 'stage', 'running')",
  );

  await runSql(
    ctx.target.db,
    "INSERT INTO artifact_holders (artifact_id, holder) SELECT id, 'operation:live' FROM artifacts LIMIT 1",
  );

  await expect(ctx.requireOwner()).resolves.toBeUndefined();
});

test('#requireOneMoveOwner passes for the set and hold of a running move-start that has not recorded its ticket', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.sourceApp.client, { name: 'dev', image: 'ubuntu' });

  await runSql(
    ctx.source.db,
    `INSERT INTO operations (id, kind, principal, params, state, current_step, result, cancel_requested, revision, created_at, started_at)
     VALUES ('start', 'move-start', 'test', '{}', 'running', 'record', '{"ticketId":"t1"}', 0, 0, 0, 0)`,
  );

  await runSql(
    ctx.source.db,
    "INSERT INTO operation_steps (operation_id, position, name, state) VALUES ('start', 0, 'record', 'running')",
  );

  await runSql(
    ctx.source.db,
    "INSERT INTO set_indexes (name, holder, digest, index_json, created_at) VALUES ('move/t1', 'set:move/t1', 'sha256:x', '{}', 0)",
  );

  await runSql(
    ctx.source.db,
    "INSERT INTO artifact_holders (artifact_id, holder) SELECT id, 'set:move/t1' FROM artifacts LIMIT 1",
  );

  await expect(ctx.requireOwner()).resolves.toBeUndefined();
});

test('#requireOneMoveOwner passes for a move whose imp disks are gone while each host holds its disk artifact', async () => {
  const ctx = await setupTest();
  const created = await ctx.startHeldMove();

  rmSync(ctx.source.storage.resolveImpPaths(created.id).disk);
  rmSync(ctx.target.storage.resolveImpPaths(created.id).disk);

  await expect(ctx.requireOwner()).resolves.toBeUndefined();
});

test('#requireOneMoveOwner passes for room held on a host while a move runs there', async () => {
  const ctx = await setupTest();

  await ctx.startHeldMove();
  await ctx.holdRoom(ctx.target, 4096);

  await expect(ctx.requireOwner()).resolves.toBeUndefined();
});

test('#requireOneMoveOwner refuses room held on a host where no operation or ticket runs', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.sourceApp.client, { name: 'dev', image: 'ubuntu' });

  await ctx.holdRoom(ctx.target, 4096);

  await expect(ctx.requireOwner()).rejects.toThrow(
    'target holds room of 4096 bytes for no operation',
  );
});
