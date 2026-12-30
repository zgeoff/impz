import { expect, onTestFinished, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { runCommand } from '@impz/process-bun';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { waitFor } from '@zgeoff/testing';
import { buildClaimToken } from '../../core/claims/build-claim-token';
import { REGISTERED_MIGRATIONS } from '../../impd/registered-migrations';
import { openPreClaimConversionDatabase } from '../../impd/test-utils/open-pre-claim-conversion-database';
import { readImpByName } from '../../platform/db/list-imps';
import { readSendTicket } from '../../platform/db/read-send-ticket';
import { runMigrations } from '../../platform/db/run-migrations';
import { toClaimKey } from '../../platform/db/to-imp-claim';
import { buildCredentialGoneError } from '../../platform/errors/build-credential-gone-error';
import { buildMoveAnnotations } from '../../test-utils/imp-ops/build-move-annotations';
import { buildSignedPeerRequest } from '../../test-utils/imp-ops/build-signed-peer-request';
import { createUbuntuImage, setupMoveHosts } from '../../test-utils/imp-ops/create-move-hosts';
import { buildOperationKiller } from '../../test-utils/platform/build-operation-killer';
import { createTestImpRightsWriter } from '../../test-utils/platform/create-test-imp-rights-writer';
import { runSql } from '../../test-utils/platform/run-sql';
import { seedImpExposure } from '../../test-utils/platform/seed-imp-exposure';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import { buildTicketHeader } from './build-ticket-header';

async function setupTest(options: Parameters<typeof setupMoveHosts>[0] = {}) {
  const ctx = await setupMoveHosts(options);

  await createUbuntuImage(ctx.source);

  return {
    ...ctx,

    // a stopped imp `dev` on the source that a start marked, with no ticket yet
    markImp: async () => {
      const created = await createReadyImp(ctx.sourceApp.client, { name: 'dev', image: 'ubuntu' });

      await ctx.sourceApp.client.imps.stop({ name: 'dev' });

      await updateImpMove(ctx.source.db, created.id, 'sending');

      return created;
    },

    // records a ticket of the target for an imp that a start marked
    recordTicket: async (impId: string) => {
      await ctx.source.impd.governed.artifactSets.publishSet({
        name: 'move/t1',
        repository: 'peer',
        artifactIds: [],
        holder: 'set:move/t1',
        annotations: buildMoveAnnotations(impId, 'dev'),
      });

      await ctx.source.moves.recordSendTicket({
        impId,
        peerIssuer: ctx.targetIssuer,
        ticket: 't1.secret',
      });
    },

    readIndex: async () => {
      const request = buildSignedPeerRequest(ctx.target, 'http://100.100.0.1:7070/move/set/index', {
        method: 'GET',
        headers: buildTicketHeader('t1.secret'),
      });

      const answer = await ctx.source.moves.respond(request, '100.100.0.2');

      await answer.arrayBuffer();
    },

    // a call that the target signs, answered by the source's peer routes
    callAsTarget: async (call: string) => {
      const request = buildSignedPeerRequest(
        ctx.target,
        `http://100.100.0.1:7070/move/send/${call}`,
        { headers: buildTicketHeader('t1.secret') },
      );

      const answer = await ctx.source.moves.respond(request, '100.100.0.2');

      return { status: answer.status, body: await answer.json() };
    },
  };
}

test('it leaves a ticketed sending imp marked after a restart', async () => {
  const ctx = await setupTest();
  const created = await ctx.markImp();

  await ctx.recordTicket(created.id);
  await ctx.source.restartImpd();
  await ctx.source.moves.waitForRecovery();

  const imp = await readImpByName(ctx.source.db, 'dev');

  expect(imp?.moveState).toBe('sending');
});

test('it unmarks after a restart a sending imp that no start or ticket holds', async () => {
  const ctx = await setupTest();

  await ctx.markImp();
  await ctx.source.restartImpd();
  await ctx.source.moves.waitForRecovery();

  const imp = await readImpByName(ctx.source.db, 'dev');

  expect(imp?.moveState).toBeNull();
});

test('it keeps a moved imp and its copy after a restart, and answers ask with moved', async () => {
  const ctx = await setupTest();
  const created = await ctx.markImp();

  await ctx.recordTicket(created.id);
  await ctx.readIndex();
  await ctx.callAsTarget('accept');
  await ctx.source.restartImpd();
  await ctx.source.moves.waitForRecovery();

  const imp = await readImpByName(ctx.source.db, 'dev');
  const asked = await ctx.callAsTarget('ask');

  expect({ moveState: imp?.moveState, asked }).toStrictEqual({
    moveState: 'moved',
    asked: { status: 200, body: { outcome: 'moved', phase: 'committed' } },
  });
});

test('it writes aborted for a ticketed imp on abort, which frees the imp, and then answers ask with aborted', async () => {
  const ctx = await setupTest();
  const created = await ctx.markImp();

  await ctx.recordTicket(created.id);
  await ctx.sourceApp.client.moves.abort({ name: 'dev' });

  const imp = await readImpByName(ctx.source.db, 'dev');
  const asked = await ctx.callAsTarget('ask');

  expect({ moveState: imp?.moveState, asked }).toStrictEqual({
    moveState: null,
    asked: { status: 200, body: { outcome: 'aborted', phase: 'open' } },
  });
});

test('it answers an accept after the sender aborted, and keeps the imp on the sender only', async () => {
  const ctx = await setupTest();
  const created = await ctx.markImp();

  await ctx.recordTicket(created.id);
  await ctx.sourceApp.client.moves.abort({ name: 'dev' });

  const accepted = await ctx.callAsTarget('accept');
  const imp = await readImpByName(ctx.source.db, 'dev');

  expect({ accepted, moveState: imp?.moveState }).toStrictEqual({
    accepted: { status: 200, body: { outcome: 'aborted', phase: 'open' } },
    moveState: null,
  });
});

test('it refuses an abort of a converted handed-over source and leaves removal to its ticket', async () => {
  const ctx = await setupTest({ source: { openDatabase: openPreClaimConversionDatabase } });
  const created = await ctx.markImp();

  await ctx.recordTicket(created.id);
  await ctx.readIndex();
  await ctx.callAsTarget('accept');

  await runSql(
    ctx.source.db,
    `UPDATE imps SET move_state = 'moved', claim_feature = NULL, claim_key = NULL,
       claim_owner_may = NULL, claim_hidden = NULL, claim_refusal = NULL WHERE id = ?`,
    [created.id],
  );

  await runMigrations(ctx.source.db, REGISTERED_MIGRATIONS);

  await ctx.source.restartImpd();
  await ctx.source.moves.waitForRecovery();

  const aborting = ctx.sourceApp.client.moves.abort({ name: 'dev' });

  await expect(aborting).rejects.toMatchObject({ code: 'CONFLICT' });

  const imp = await readImpByName(ctx.source.db, 'dev');

  const disk = ctx.source.storage.resolveImpPaths(created.id).disk;

  expect(imp).toMatchObject({ moveState: 'moved', claim: { ownerMay: 'remove', isHidden: true } });
  expect(toClaimKey(imp?.claim)).toStrictEqual({ feature: 'moves', key: 'gone/t1' });
  expect(existsSync(disk)).toBe(true);

  await expect(ctx.sourceApp.client.moves.status({ name: created.id })).resolves.toMatchObject({
    state: 'moved',
    set: { outcome: 'moved' },
  });

  await ctx.callAsTarget('done');

  const removed = await readImpByName(ctx.source.db, 'dev');

  expect({ row: removed, disk: existsSync(disk) }).toStrictEqual({ row: undefined, disk: false });
});

test('it lets an imp start again once an abort takes off a mark that no ticket holds', async () => {
  const ctx = await setupTest();

  await ctx.markImp();
  await ctx.sourceApp.client.moves.abort({ name: 'dev' });

  const started = await ctx.sourceApp.client.imps.start({ name: 'dev' });

  expect(started.state).toBe('running');
});

test('it keeps the unresolved source stopped until the operator aborts it after a restart', async () => {
  const ctx = await setupTest();
  const created = await ctx.markImp();

  await updateImpMove(ctx.source.db, created.id, 'moved');

  await ctx.source.restartImpd();
  await ctx.source.moves.waitForRecovery();

  const client = ctx.sourceApp.client;

  const status = await client.moves.status({ name: 'dev' });

  const refusal = {
    code: 'MOVING',
    message: 'dev is moving between hosts; try again in 30 s',
    data: { retryAfterS: 30 },
  };

  expect(status).toStrictEqual({ state: 'moved' });

  await expect(client.imps.start({ name: 'dev' })).rejects.toMatchObject(refusal);
  await expect(client.imps.remove({ name: 'dev' })).rejects.toMatchObject(refusal);

  await client.moves.abort({ name: 'dev' });

  const started = await ctx.sourceApp.client.imps.start({ name: 'dev' });

  expect(started.state).toBe('running');
});

test('#abort refuses a caller whose guard fails, and leaves the imp marked', async () => {
  const ctx = await setupTest();

  await ctx.markImp();

  const aborting = ctx.source.impd.moves.abort({ kind: 'name', name: 'dev' }, () =>
    Promise.reject(buildCredentialGoneError()),
  );

  await expect(aborting).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const listed = await ctx.sourceApp.client.imps.get({ name: 'dev' });

  expect(listed.move).toBe('sending');
});

test('it reports no move in the status of a name that holds no imp', async () => {
  const ctx = await setupTest();
  const status = await ctx.sourceApp.client.moves.status({ name: 'nothing-here' });

  expect(status).toStrictEqual({ state: null });
});

test('it lists a marked imp as sending', async () => {
  const ctx = await setupTest();

  await ctx.markImp();

  const listed = await ctx.sourceApp.client.imps.get({ name: 'dev' });

  expect(listed.move).toBe('sending');
});

test('it refuses a start of a marked imp with MOVING and a retry after 30 s', async () => {
  const ctx = await setupTest();

  await ctx.markImp();

  await expect(ctx.sourceApp.client.imps.start({ name: 'dev' })).rejects.toMatchObject({
    code: 'MOVING',
    cause: { response: { status: 409 } },
    data: { retryAfterS: 30 },
  });
});

test('it refuses a destroy of a marked imp with MOVING and a retry after 30 s', async () => {
  const ctx = await setupTest();

  await ctx.markImp();

  await expect(ctx.sourceApp.client.imps.remove({ name: 'dev' })).rejects.toMatchObject({
    code: 'MOVING',
    cause: { response: { status: 409 } },
    data: { retryAfterS: 30 },
  });
});

test('it refuses a disk resize of a marked imp with MOVING and a retry after 30 s', async () => {
  const ctx = await setupTest();

  await ctx.markImp();

  await expect(
    ctx.sourceApp.client.imps.resizeDisk({ name: 'dev', diskMib: 2048 }),
  ).rejects.toMatchObject({
    code: 'MOVING',
    cause: { response: { status: 409 } },
    data: { retryAfterS: 30 },
  });
});

test('it refuses a checkpoint of a marked imp with MOVING and a retry after 30 s', async () => {
  const ctx = await setupTest();

  await ctx.markImp();

  await expect(ctx.sourceApp.client.checkpoints.create({ name: 'dev' })).rejects.toMatchObject({
    code: 'MOVING',
    cause: { response: { status: 409 } },
    data: { retryAfterS: 30 },
  });
});

test('it answers a raw start of a marked imp with 409 and a Retry-After header', async () => {
  const ctx = await setupTest();

  await ctx.markImp();

  const raw = await ctx.source.impd.api.app.handle(
    new Request('http://impd.test/rpc/imps/start', {
      method: 'POST',
      headers: { authorization: `Bearer ${TEST_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ json: { name: 'dev' } }),
    }),
  );

  expect({ status: raw.status, retryAfter: raw.headers.get('retry-after') }).toStrictEqual({
    status: 409,
    retryAfter: '30',
  });
});

test('it refuses an unexpose of a marked imp', async () => {
  const ctx = await setupTest();

  await ctx.markImp();

  await expect(ctx.sourceApp.client.imps.unexpose({ name: 'dev' })).rejects.toMatchObject({
    code: 'MOVING',
  });
});

test('it writes no exposure change to a marked imp', async () => {
  const ctx = await setupTest();
  const created = await ctx.markImp();

  const writeImpRights = createTestImpRightsWriter(ctx.source.db);

  const written = writeImpRights.writeExposure(
    { id: created.id, name: 'dev', project: null },
    { auth: 'none', user: null, hash: null },
  );

  await expect(written).rejects.toMatchObject({ code: 'MOVING' });
});

test('it refuses to move a public imp, and leaves it unmarked', async () => {
  const ctx = await setupTest();
  const created = await createReadyImp(ctx.sourceApp.client, { name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  await seedImpExposure(ctx.source.db, created.id, { auth: 'none', user: null, hash: null });

  const moving = ctx.runMove('dev');

  await expect(moving).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

  const imp = await readImpByName(ctx.source.db, 'dev');

  expect(imp?.moveState).toBeNull();
});

test.each(['returned', 'pruned'])(
  'it rechecks ownership under the turn when done waits and the imp or ticket changes (%s)',
  async (change) => {
    const ctx = await setupTest();
    const imp = await ctx.markImp();

    await ctx.recordTicket(imp.id);
    await ctx.readIndex();

    const accepted = await ctx.callAsTarget('accept');

    expect(accepted.status).toBe(200);

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    const hold = ctx.source.imps.withImpId(
      imp.id,
      async () => {
        entered.resolve();

        await release.promise;

        if (change === 'returned') {
          await updateImpMove(ctx.source.db, imp.id, null);
        } else {
          // A concurrent done finished and its ticket was pruned before this retry got the turn.
          await runSql(ctx.source.db, "DELETE FROM move_send_reads WHERE ticket_id='t1'");
          await runSql(ctx.source.db, "DELETE FROM move_send_outcomes WHERE ticket_id='t1'");
          await runSql(ctx.source.db, "DELETE FROM move_send_tickets WHERE id='t1'");
        }
      },
      { token: buildClaimToken('moves', 'gone/t1'), removal: 'internal' },
    );

    await entered.promise;

    const finishing = ctx.callAsTarget('done');

    try {
      await waitFor(() => {
        expect(ctx.source.imps.countTurnQueue(imp.id)).toBe(2);
      });
    } finally {
      release.resolve();
    }

    await hold;

    const answer = await finishing;
    const returned = await readImpByName(ctx.source.db, 'dev');
    const ticket = await readSendTicket(ctx.source.db, 't1');

    expect(answer).toMatchObject({ status: 200, body: { outcome: 'moved' } });

    const moveState = change === 'returned' ? null : 'moved';

    expect(returned).toMatchObject({ id: imp.id, moveState });

    if (change === 'returned') {
      expect(ticket?.done_at).toBeNumber();
    } else {
      expect(ticket).toBeUndefined();
    }

    expect(existsSync(ctx.source.storage.resolveImpPaths(imp.id).disk)).toBeTrue();
  },
);

test.each(['sender', 'receiver'])(
  'it opens the API without joining the %s removal already in recovery',
  async (role) => {
    const cut = buildOperationKiller({
      stopAt: 1,
      moment: 'after-commit',
      step: { kind: 'imp.remove', name: 'disk', state: 'running' },
    });

    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    onTestFinished(() => {
      release.resolve();
    });

    let attempts = 0;

    const ctx = await setupTest({
      source: {
        wrapDatabase: cut.wrap,
        createStorage: (dataDir) => {
          const storage = createXfsBackend({
            dataDir,
            run: runCommand,
            now: Date.now,
            cloneFile: copyFile,
          });

          return {
            ...storage,
            removeImpDisk: async (id, checks) => {
              attempts += 1;

              reached.resolve();

              await release.promise;

              await storage.removeImpDisk(id, checks);
            },
          };
        },
      },
    });

    let id: string;

    if (role === 'sender') {
      const made = await ctx.markImp();

      id = made.id;

      await ctx.recordTicket(id);
      await ctx.readIndex();
      await ctx.callAsTarget('accept');
      await Promise.race([cut.stopped, ctx.callAsTarget('done')]);
    } else {
      const made = await ctx.source.imps.createImp({
        name: 'dev',
        image: 'ubuntu',
        start: false,
        moveTicketId: 'expired',
      });

      id = made.id;

      await Promise.race([cut.stopped, ctx.source.imps.destroyStagedImp(id, 'expired')]);
    }

    expect(cut.countWrites()).toBe(1);

    const restarting = ctx.source.restartImpd();

    try {
      await Promise.all([restarting, reached.promise]);

      expect(ctx.source.imps.countTurnQueue(id)).toBe(1);
    } finally {
      release.resolve();
    }

    await waitFor(async () => {
      const remaining = await readImpByName(ctx.source.db, 'dev');

      expect(remaining).toBeUndefined();
    });

    expect(attempts).toBe(1);

    if (role === 'sender') {
      const answer = await ctx.callAsTarget('done');

      expect(answer).toMatchObject({ status: 200, body: { outcome: 'moved' } });

      const ticket = await readSendTicket(ctx.source.db, 't1');

      expect(ticket?.done_at).toBeNumber();
    }
  },
);
