import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { openDatabaseFile } from '@impz/testing/stand-in/platform/open-database-file';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { buildCredentialGoneError } from '../../platform/errors/build-credential-gone-error';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildStubHostCall } from '../../test-utils/identity/build-stub-host-call';
import { buildMockBackupConfig } from '../../test-utils/imp-ops/build-mock-backup-config';
import { buildStubRestic } from '../../test-utils/imp-ops/build-stub-restic';
import { createBackups } from './create-backups';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const repoDir = mkdtempSync(join(tmpdir(), 'impd-backups-'));

  stack.defer(() => {
    rmSync(repoDir, { recursive: true, force: true });
  });

  const host = await startTestImpd(stack, { frozenClockMs: Date.UTC(2026, 9, 2) });

  const restic = buildStubRestic({ repoDir, now: () => new Date(host.now()) });

  const createPart = (
    intervalS: number,
    requireLive: Parameters<typeof createBackups>[0]['requireLive'] = () =>
      Promise.reject(new Error('This test makes no call.')),
  ) => {
    const part = createBackups({
      service: {
        ...host.impd.backupWork,
        runCommand,
        dataDir: host.dataDir,
        db: host.db,
        openDatabase: openDatabaseFile,
        imps: host.imps,
        networks: host.impd.networks,
        storage: host.storage,
        diskBudget: host.diskBudget,
        restic: restic.restic,
        now: host.now,
        backup: buildMockBackupConfig({ intervalS }),
      },
      requireLive,
    });

    const [loop] = part.loops ?? [];

    invariant(loop && part.afterImps && part.listWarnings);

    return { ...part, loop, afterImps: part.afterImps, listWarnings: part.listWarnings };
  };

  return Object.assign(host, { stack, restic, createPart });
}

test('it tells the caller of each backup call what to set on a host with backups off', async () => {
  const ctx = await setupTest();

  const answers = await Promise.allSettled([
    ctx.client.backups.run({}),
    ctx.client.backups.list({}),
    ctx.client.backups.restore({ all: true }),
    ctx.client.backups.check({}),
  ]);

  const refusal = {
    status: 'rejected',
    reason: {
      code: 'PRECONDITION_FAILED',
      message:
        'backups are off: set IMP_BACKUP_REPOSITORY (docs/guides/backups.md#set-up-and-check-a-backup)',
    },
  };

  expect(answers).toMatchObject([refusal, refusal, refusal, refusal]);
});

test('it says that the host has backups only once a repository is set', async () => {
  const ctx = await setupTest();
  const off = await ctx.client.system.features();

  await using stack = new AsyncDisposableStack();

  const host = await startTestImpd(stack, {
    env: { IMP_BACKUP_REPOSITORY: 'store', IMP_BACKUP_PASSWORD_FILE: 'password-file' },
  });

  const on = await host.client.system.features();

  expect([off.features.backups, on.features.backups]).toStrictEqual([false, true]);
});

test('it warns in the host’s info once no backup has worked for two intervals', async () => {
  await using stack = new AsyncDisposableStack();

  const host = await startTestImpd(stack, {
    frozenClockMs: Date.UTC(2026, 9, 2),
    env: {
      IMP_BACKUP_REPOSITORY: 'store',
      IMP_BACKUP_PASSWORD_FILE: 'password-file',
      IMP_BACKUP_INTERVAL_S: '3600',
    },
  });

  const before = await host.client.system.info();

  host.setClock(Date.UTC(2026, 9, 2, 2));

  const after = await host.client.system.info();

  expect([before, after].map((info) => info.warnings)).toStrictEqual([
    [],
    [
      {
        code: 'BACKUP_OVERDUE',
        message:
          'BACKUP_OVERDUE: no backup has worked for 2 intervals; `impz backups run` tries again and says why it fails',
      },
    ],
  ]);
});

test('it runs a backup when one is due, and no other until the interval has gone by', async () => {
  const ctx = await setupTest();

  const part = ctx.createPart(3600);

  await part.loop.run();

  ctx.setClock(Date.UTC(2026, 9, 2, 0, 59));

  await part.loop.run();

  const early = ctx.restic.readSnapshots().length;

  ctx.setClock(Date.UTC(2026, 9, 2, 1));

  await part.loop.run();

  expect([early, ctx.restic.readSnapshots().length]).toStrictEqual([1, 2]);
});

test.each([
  { form: 'at the interval when it is short', intervalS: 60, everyMs: 60_000 },
  { form: 'every five minutes when it is long', intervalS: 21_600, everyMs: 300_000 },
])('it looks for a backup that is due $form', async (row) => {
  const ctx = await setupTest();

  const part = ctx.createPart(row.intervalS);

  expect(part.loop.everyMs).toBe(row.everyMs);
});

test('it warns again only two intervals after the last backup that worked, across a restart', async () => {
  const ctx = await setupTest();

  const first = ctx.createPart(3600);

  await first.loop.run();

  ctx.setClock(Date.UTC(2026, 9, 2, 1, 59));

  const restarted = ctx.createPart(3600);

  await restarted.afterImps();

  const early = restarted.listWarnings();

  ctx.setClock(Date.UTC(2026, 9, 2, 2));

  const late = restarted.listWarnings();

  expect([early, late.map((warning) => warning.code)]).toStrictEqual([[], ['BACKUP_OVERDUE']]);
});

test('it refuses a caller whose credential ended, and backs nothing up', async () => {
  const ctx = await setupTest();

  const part = ctx.createPart(3600, () => Promise.reject(buildCredentialGoneError()));
  const refused = part.procedures.backups.run({}, buildStubHostCall(buildMockPrincipal()));

  await expect(refused).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  expect(ctx.restic.calls).toStrictEqual([]);
});
