import { expect, onTestFinished, test } from 'bun:test';
import { copyFileSync, existsSync } from 'node:fs';
import { runCommand } from '@impz/process-bun';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { toSettledResult } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { readImpById } from '../platform/db/list-imps';
import { runMigrations } from '../platform/db/run-migrations';
import { toClaimKey } from '../platform/db/to-imp-claim';
import { createUbuntuImage, setupMoveHosts } from '../test-utils/imp-ops/create-move-hosts';
import { runSql } from '../test-utils/platform/run-sql';
import { createXfsBackend } from '../vm/storage/create-xfs-backend';
import { REGISTERED_MIGRATIONS } from './registered-migrations';
import { openPreClaimConversionDatabase } from './test-utils/open-pre-claim-conversion-database';

async function setupTest(options: Parameters<typeof setupMoveHosts>[0] = {}) {
  const ctx = await setupMoveHosts({
    ...options,
    source: { ...options.source, openDatabase: openPreClaimConversionDatabase },
  });

  await createUbuntuImage(ctx.source);

  const client = ctx.sourceApp.client;

  const imp = await createReadyImp(client, { name: 'dev', image: 'ubuntu' });

  await client.imps.stop({ name: 'dev' });

  return {
    ...ctx,
    client,
    imp,
    convert: () => runMigrations(ctx.source.db, REGISTERED_MIGRATIONS),
  };
}

test('it keeps a converted uncertain source on disk until the operator aborts', async () => {
  const ctx = await setupTest();

  const db = ctx.source.db;
  const id = ctx.imp.id;

  await runSql(db, "UPDATE imps SET move_state = 'moved' WHERE id = ?", [id]);

  await ctx.convert();
  await ctx.source.restartImpd();
  await ctx.source.moves.waitForRecovery();

  const disk = ctx.source.storage.resolveImpPaths(id).disk;
  const target = { name: id };
  const refusal = { code: 'MOVING', data: { retryAfterS: 30 } };

  await expect(ctx.client.imps.get(target)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(ctx.client.moves.status(target)).resolves.toStrictEqual({ state: 'moved' });
  await expect(ctx.client.imps.start(target)).rejects.toMatchObject(refusal);
  await expect(ctx.client.imps.remove(target)).rejects.toMatchObject(refusal);

  const retained = existsSync(disk);

  await ctx.client.moves.abort(target);

  const started = await ctx.client.imps.start(target);
  const stored = await runSql(db, 'SELECT move_state, claim_key FROM imps WHERE id = ?', [id]);

  expect({ retained, state: started.state, stored }).toStrictEqual({
    retained: true,
    state: 'running',
    stored: [{ move_state: 'moved', claim_key: null }],
  });
});

test.each([
  { mark: 'receiving', ticket: undefined },
  { mark: 'moved', ticket: 'accepted' },
] as const)(
  'it opens listeners with a converted $mark copy blocked in removal',
  async (fixture) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const progress = { ready: false };

    onTestFinished(() => {
      release.resolve();
    });

    const ctx = await setupTest({
      source: {
        createStorage: (dataDir) => {
          const storage = createXfsBackend({
            dataDir,
            run: runCommand,
            now: Date.now,
            cloneFile: (source, target) => {
              copyFileSync(source, target);

              return Promise.resolve();
            },
          });

          return {
            ...storage,
            removeImpDisk: async (...args) => {
              entered.resolve();

              await release.promise;

              return storage.removeImpDisk(...args);
            },
          };
        },
      },
    });

    const db = ctx.source.db;
    const id = ctx.imp.id;

    await runSql(db, 'UPDATE imps SET move_state = ? WHERE id = ?', [fixture.mark, id]);

    if (fixture.ticket !== undefined) {
      await runSql(
        db,
        `INSERT INTO move_send_tickets
        (id,secret_sha256,imp_id,imp_name,peer_issuer,set_name,phase,issued_at,expires_at,done_requested_at)
        VALUES ('done','hash',?,'dev','peer','move/done',?,1,2,3)`,
        [id, fixture.ticket],
      );

      await runSql(db, "INSERT INTO move_send_outcomes VALUES ('done','moved',2)");
    }

    await ctx.convert();

    const restart = (async () => {
      await ctx.source.restartImpd();

      progress.ready = true;
    })();

    await entered.promise;

    ctx.source.advance(30_001);

    const opened = await toSettledResult(
      waitFor(
        async () => {
          expect(progress.ready).toBe(true);

          const imps = await ctx.client.imps.list();

          expect(imps).toStrictEqual([]);
        },
        { timeoutMs: 700 },
      ),
    );

    release.resolve();

    await restart;

    await ctx.source.moves.waitForRecovery();

    const after = await readImpById(db, id);

    expect({ opened: opened.status, after }).toStrictEqual({
      opened: 'fulfilled',
      after: undefined,
    });
  },
);

test('it removes the disk of a converted destination abandoned before it was ticketed', async () => {
  const ctx = await setupTest();

  const id = ctx.imp.id;
  const db = ctx.source.db;
  const disk = ctx.source.storage.resolveImpPaths(id).disk;

  await runSql(db, "UPDATE imps SET move_state = 'receiving' WHERE id = ?", [id]);

  await ctx.convert();

  const converted = await readImpById(db, id);

  const before = existsSync(disk);

  await ctx.source.restartImpd();
  await ctx.source.moves.waitForRecovery();

  const after = await readImpById(db, id);

  expect({
    owner: toClaimKey(converted?.claim),
    before,
    after,
    disk: existsSync(disk),
  }).toStrictEqual({
    owner: { feature: 'moves', key: `orphan-arrival/${id}` },
    before: true,
    after: undefined,
    disk: false,
  });
});
