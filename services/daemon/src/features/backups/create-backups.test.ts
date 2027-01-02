import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitForOperation } from '@impz/client';
import { readOperationsOfKind } from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { ignoreRejection, toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { listImps } from '../../core/rows/list-imps';
import { buildMockBackupConfig } from '../../test-utils/features/build-mock-backup-config';
import { buildStubRestic } from '../../test-utils/features/build-stub-restic';
import { createStubResticCommand } from '../../test-utils/features/create-stub-restic-command';
import { buildOperationKiller } from '../../test-utils/platform/build-operation-killer';
import { runSql } from '../../test-utils/platform/run-sql';
import { createBackups } from './create-backups';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(stack.disposeAsync.bind(stack));

  const repoDir = mkdtempSync(join(tmpdir(), 'impd-backups-'));

  stack.defer(() => {
    rmSync(repoDir, { recursive: true, force: true });
  });

  const frozenClockMs = Date.UTC(2026, 9, 2);
  const restic = buildStubRestic({ repoDir, now: () => new Date(frozenClockMs) });

  const startHostWithoutBackups = async () => {
    const host = await startTestImpd(stack, { frozenClockMs });

    const scheduleRestic = buildStubRestic({ repoDir, now: () => new Date(host.now()) });

    const createPart = (intervalS: number) => {
      const part = createBackups({
        service: {
          ...host.impd.backupWork,
          runCommand,
          storage: host.storage,
          diskBudget: host.diskBudget,
          restic: scheduleRestic.restic,
          now: host.now,
          backup: buildMockBackupConfig({ intervalS }),
        },
        readLive: () => Promise.reject(new Error('This test makes no call.')),
        begin: () => Promise.reject(new Error('This test makes no call.')),
        runOperation: () => Promise.reject(new Error('This test makes no call.')),
      });

      const [loop] = part.loops ?? [];

      invariant(loop && part.afterImps && part.listWarnings);

      return { ...part, loop, afterImps: part.afterImps, listWarnings: part.listWarnings };
    };

    return { client: host.client, setClock: host.setClock, createPart, restic: scheduleRestic };
  };

  const startHostWithBackups = (
    intervalS: number,
    options: Pick<NonNullable<Parameters<typeof startTestImpd>[1]>, 'wrapDatabase'> = {},
  ) =>
    startTestImpd(stack, {
      ...options,
      frozenClockMs,
      boundaries: { runCommand: createStubResticCommand(restic.restic) },
      env: {
        IMP_BACKUP_REPOSITORY: 'store',
        IMP_BACKUP_PASSWORD_FILE: 'password-file',
        IMP_BACKUP_INTERVAL_S: String(intervalS),
      },
    });

  return {
    restic,
    startHostWithoutBackups,
    startHostWithBackups,

    // a host with the imp `dev` in one backup
    startBackedUpHost: async () => {
      const backedUp = await startHostWithBackups(3600);

      await backedUp.createTestImage('base');

      writeFileSync(join(backedUp.dataDir, 'images', 'base', 'config.json'), '{}');

      await backedUp.imps.createImp({ name: 'dev', start: false });
      await backedUp.client.backups.run();

      return backedUp;
    },

    // stops the next work of restic until the test lets it go on
    holdRestic: () => {
      const reached = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();

      onTestFinished(() => {
        released.resolve();
      });

      const hold = () => {
        reached.resolve();

        return released.promise;
      };

      restic.state.onCommand = hold;
      restic.state.onRestore = hold;

      return {
        reached: reached.promise,
        release: () => {
          released.resolve();
        },
      };
    },
  };
}

test('it tells the caller of each backup call what to set on a host with backups off', async () => {
  const ctx = setupTest();

  const disabled = await ctx.startHostWithoutBackups();

  const answers = await Promise.allSettled([
    disabled.client.backups.run({}),
    disabled.client.backups.list({}),
    disabled.client.backups.restore({ all: true }),
    disabled.client.backups.check({}),
  ]);

  const refusal = {
    status: 'rejected',
    reason: {
      code: 'PRECONDITION_FAILED',
      message:
        'backups are off: set IMP_BACKUP_REPOSITORY and IMP_BACKUP_PASSWORD_FILE, and restart imp-host',
    },
  };

  expect(answers).toMatchObject([refusal, refusal, refusal, refusal]);
});

test('it says that the host has backups only once a repository is set', async () => {
  const ctx = setupTest();

  const disabled = await ctx.startHostWithoutBackups();
  const off = await disabled.client.system.features();
  const host = await ctx.startHostWithBackups(3600);
  const on = await host.client.system.features();

  expect([off.features.backups, on.features.backups]).toStrictEqual([false, true]);
});

test('it warns in the info of the host once no backup has worked for two intervals', async () => {
  const ctx = setupTest();

  const host = await ctx.startHostWithBackups(3600);
  const before = await host.client.system.info();

  host.setClock(Date.UTC(2026, 9, 2, 2));

  const after = await host.client.system.info();

  expect([before, after].map((info) => info.warnings)).toStrictEqual([
    [],
    [
      {
        code: 'BACKUP_OVERDUE',
        message: 'BACKUP_OVERDUE: no backup has worked for 2 intervals; the daemon log says why',
      },
    ],
  ]);
});

test('it runs a backup when one is due, and no other until the interval has gone by', async () => {
  const ctx = setupTest();

  const disabled = await ctx.startHostWithoutBackups();

  const part = disabled.createPart(3600);

  await part.loop.run();

  disabled.setClock(Date.UTC(2026, 9, 2, 0, 59));

  await part.loop.run();

  const early = disabled.restic.readSnapshots().length;

  disabled.setClock(Date.UTC(2026, 9, 2, 1));

  await part.loop.run();

  expect([early, disabled.restic.readSnapshots().length]).toStrictEqual([1, 2]);
});

test.each([
  { form: 'at the interval when it is short', intervalS: 60, everyMs: 60_000 },
  { form: 'every five minutes when it is long', intervalS: 21_600, everyMs: 300_000 },
])('it looks for a backup that is due $form', async (row) => {
  const ctx = setupTest();

  const disabled = await ctx.startHostWithoutBackups();

  const part = disabled.createPart(row.intervalS);

  expect(part.loop.everyMs).toBe(row.everyMs);
});

test('it warns again only two intervals after the last backup that worked, across a restart', async () => {
  const ctx = setupTest();

  const disabled = await ctx.startHostWithoutBackups();

  const first = disabled.createPart(3600);

  await first.loop.run();

  disabled.setClock(Date.UTC(2026, 9, 2, 1, 59));

  const restarted = disabled.createPart(3600);

  await restarted.afterImps();

  const early = restarted.listWarnings();

  disabled.setClock(Date.UTC(2026, 9, 2, 2));

  const late = restarted.listWarnings();

  expect([early, late]).toStrictEqual([
    [],
    [
      {
        code: 'BACKUP_OVERDUE',
        message: 'BACKUP_OVERDUE: no backup has worked for 2 intervals; the daemon log says why',
      },
    ],
  ]);
});

test('#run answers with its operation before the backup ends, and the backup is made', async () => {
  const ctx = setupTest();

  const host = await ctx.startBackedUpHost();

  const held = ctx.holdRestic();
  const caller = host.buildRawClient(TEST_TOKEN);

  const answer = await caller.backups.run({});

  await held.reached;

  held.release();

  const ended = await waitForOperation(caller, answer.operationID ?? '');

  expect({ answer, ended }).toStrictEqual({
    answer: { operationID: expect.any(String), state: 'running', result: null, error: null },
    ended: {
      id: answer.operationID ?? '',
      kind: 'backup.run',
      impID: null,
      parentID: null,
      principal: { iss: expect.toStartWith('host:'), sub: 'token:root' },
      retryKey: null,
      state: 'succeeded',
      currentStep: null,
      steps: [
        {
          name: 'run',
          state: 'succeeded',
          startedAt: expect.toBeValidDate(),
          endedAt: expect.toBeValidDate(),
        },
      ],
      result: {
        snapshotID: 'snap2',
        imps: ['dev'],
        skipped: [],
        excluded: [],
        dataAddedBytes: 10,
        durationMs: expect.toBeNumber(),
      },
      error: null,
      cancelRequested: false,
      revision: expect.toBeNumber(),
      createdAt: expect.toBeValidDate(),
      startedAt: expect.toBeValidDate(),
      endedAt: expect.toBeValidDate(),
    },
  });
});

test('#run answers with what it saved when the backup ends within the wait', async () => {
  const ctx = setupTest();

  const host = await ctx.startBackedUpHost();
  const answer = await host.buildRawClient(TEST_TOKEN).backups.run({ waitSeconds: 25 });

  expect(answer).toStrictEqual({
    operationID: expect.any(String),
    state: 'succeeded',
    result: {
      snapshotID: 'snap2',
      imps: ['dev'],
      skipped: [],
      excluded: [],
      dataAddedBytes: 10,
      durationMs: expect.toBeNumber(),
    },
    error: null,
  });
});

// a cancel that comes after the backup's one step leaves its report
test.each(['succeeded', 'cancelled'])(
  'it shows the snapshotID of a %s backup that impd stored with a snapshotId',
  async (state) => {
    const ctx = setupTest();

    const host = await ctx.startBackedUpHost();

    // impd stored this name until v9
    await runSql(
      host.db,
      `UPDATE operations SET state = ?, result = json_set(json_remove(result, '$.snapshotID'), '$.snapshotId', 'snap1') WHERE kind = 'backup.run'`,
      [state],
    );

    const [ended] = await host.client.operations.list({ limit: 1 });

    expect(ended?.result).toStrictEqual({
      snapshotID: 'snap1',
      imps: ['dev'],
      skipped: [],
      excluded: [],
      dataAddedBytes: 10,
      durationMs: expect.toBeNumber(),
    });
  },
);

test('#restore answers with its operation before the imp is back, and the imp comes', async () => {
  const ctx = setupTest();

  await ctx.startBackedUpHost();

  const fresh = await ctx.startHostWithBackups(3600);

  const held = ctx.holdRestic();
  const caller = fresh.buildRawClient(TEST_TOKEN);

  const answer = await caller.backups.restore({ name: 'dev' });

  await held.reached;

  held.release();

  const ended = await waitForOperation(caller, answer.operationID ?? '');
  const imps = await listImps(fresh.db);

  expect({
    answer,
    ended: [ended.kind, ended.state, ended.error, ended.result],
    imps: imps.map((imp) => imp.name),
  }).toStrictEqual({
    answer: { operationID: expect.any(String), state: 'running', result: null, error: null },
    ended: [
      'backup.restore',
      'succeeded',
      null,
      {
        imps: [{ id: imps[0]?.id ?? '', name: 'dev', project: null }],
        skippedGrants: [],
        notRestorable: [],
        loweredCpuLimits: [],
        wasPublic: [],
      },
    ],
    imps: ['dev'],
  });
});

test('#restore answers with what came back when the restore ends within the wait', async () => {
  const ctx = setupTest();

  const host = await ctx.startBackedUpHost();

  const answer = await host
    .buildRawClient(TEST_TOKEN)
    .backups.restore({ name: 'dev', as: 'copy', waitSeconds: 25 });

  const copy = await host.client.imps.get({ name: 'copy' });

  expect(answer).toStrictEqual({
    operationID: expect.any(String),
    state: 'succeeded',
    result: {
      imps: [{ id: copy.id, name: 'copy', project: null }],
      skippedGrants: [],
      notRestorable: [],
      loweredCpuLimits: [],
      wasPublic: [],
    },
    error: null,
  });
});

test('#check answers with its operation before the check ends', async () => {
  const ctx = setupTest();

  const host = await ctx.startBackedUpHost();

  const held = ctx.holdRestic();
  const caller = host.buildRawClient(TEST_TOKEN);

  const answer = await caller.backups.check({});

  await held.reached;

  held.release();

  const ended = await waitForOperation(caller, answer.operationID ?? '');

  expect({
    answer,
    ended: [ended.kind, ended.state, ended.error, ended.result],
  }).toStrictEqual({
    answer: { operationID: expect.any(String), state: 'running', result: null, error: null },
    ended: ['backup.check', 'succeeded', null, null],
  });
});

test('#check answers that the check has ended when it ends within the wait', async () => {
  const ctx = setupTest();

  const host = await ctx.startBackedUpHost();
  const answer = await host.buildRawClient(TEST_TOKEN).backups.check({ waitSeconds: 25 });
  const status = await host.client.backups.list({});

  expect({ answer, lastCheck: status.lastCheck }).toStrictEqual({
    answer: {
      operationID: expect.any(String),
      state: 'succeeded',
      result: null,
      error: null,
    },
    lastCheck: { at: new Date(Date.UTC(2026, 9, 2)) },
  });
});

test('#check fails on a damaged repository, and the list of the backups says what it found', async () => {
  const ctx = setupTest();

  const host = await ctx.startBackedUpHost();

  ctx.restic.state.failCheck = true;

  const answer = await host.buildRawClient(TEST_TOKEN).backups.check({ waitSeconds: 25 });
  const status = await host.client.backups.list({});

  expect({ state: answer.state, lastCheck: status.lastCheck }).toStrictEqual({
    state: 'failed',
    lastCheck: {
      at: new Date(Date.UTC(2026, 9, 2)),
      error: expect.toInclude('ciphertext verification failed'),
    },
  });
});

test('it backs nothing up for a caller whose credential ends while the backup waits for its turn', async () => {
  const ctx = setupTest();

  const host = await ctx.startBackedUpHost();
  const made = await host.client.tokens.create({ name: 'ci', scope: 'manage' });

  const held = ctx.holdRestic();
  const owner = host.buildRawClient(TEST_TOKEN);

  await owner.backups.check({});

  await held.reached;

  const waiting = await host.buildRawClient(made.secret).backups.run({});

  await host.client.tokens.remove({ name: 'ci' });

  held.release();

  const ending = waitForOperation(owner, waiting.operationID ?? '');

  await expect(ending).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  expect(ctx.restic.readSnapshots()).toHaveLength(1);
});

test('it ends a backup that is cancelled during its upload, and keeps no backup of it', async () => {
  const ctx = setupTest();

  const host = await ctx.startBackedUpHost();

  const held = ctx.holdRestic();
  const caller = host.buildRawClient(TEST_TOKEN);

  const running = await caller.backups.run({});

  await held.reached;

  await caller.operations.cancel({ id: running.operationID ?? '' });

  held.release();

  await expect(waitForOperation(caller, running.operationID ?? '')).rejects.toMatchObject({
    code: 'CANCELLED',
  });

  const ended = await caller.operations.get({ id: running.operationID ?? '' });

  expect({ state: ended.state, snapshots: ctx.restic.readSnapshots().length }).toStrictEqual({
    state: 'cancelled',
    snapshots: 1,
  });
});

test('it says what to do about a restore that a restart cut, and the same restore then works', async () => {
  const ctx = setupTest();

  await ctx.startBackedUpHost();

  const fresh = await ctx.startHostWithBackups(3600);

  const held = ctx.holdRestic();
  const caller = fresh.buildRawClient(TEST_TOKEN);

  const cut = await caller.backups.restore({ name: 'dev' });

  await held.reached;

  await fresh.restartImpd();

  held.release();

  const ended = await caller.operations.get({ id: cut.operationID ?? '' });
  const again = await caller.backups.restore({ name: 'dev', waitSeconds: 25 });

  expect({
    ended: [ended.state, ended.error],
    again: again.result?.imps.map((imp) => imp.name),
  }).toStrictEqual({
    ended: [
      'failed',
      {
        code: 'INTERRUPTED',
        message:
          'impd stopped before the restore ended, and the imps that came back stay. Run a restore of every imp again, and it brings back the rest. Run a restore of one imp again only if the imp is not here.',
      },
    ],
    again: ['dev'],
  });
});

test('it says the same when the restart falls before the stored restore has begun', async () => {
  const ctx = setupTest();

  await ctx.startBackedUpHost();

  const killer = buildOperationKiller({
    moment: 'after-commit',
    stopAt: 1,
    step: { kind: 'backup.restore', name: 'restore', state: 'queued' },
  });

  const fresh = await ctx.startHostWithBackups(3600, { wrapDatabase: killer.wrap });

  const asked = fresh.client.backups.restore({ name: 'dev' });

  ignoreRejection(asked, 'no answer comes from an impd that has stopped');

  await killer.stopped;

  await fresh.restartImpd();

  const [stored] = await readOperationsOfKind(fresh.db, 'backup.restore');

  invariant(stored);

  const ended = await toSettledResult(waitForOperation(fresh.client, stored.id));

  expect(ended).toStrictEqual({
    status: 'rejected',
    reason: expect.objectContaining({
      code: 'INTERRUPTED',
      message: expect.toStartWith('impd stopped before the restore ended'),
    }),
  });
});
