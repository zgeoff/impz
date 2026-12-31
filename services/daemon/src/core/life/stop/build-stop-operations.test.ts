import { expect, onTestFinished, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, rename, rmdir } from 'node:fs/promises';
import { appendEvent, readEventsAfter, readOperationsOfKind } from '@impz/durable';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection, toSettledResult } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { readImpById } from '../../../platform/db/list-imps';
import { joinImpTransaction } from '../../../platform/db/with-imp-transaction';
import { buildOperationKiller } from '../../../test-utils/platform/build-operation-killer';
import { buildTestVmPaths } from '../../../test-utils/vm/build-test-vm-paths';
import { readSleepMeta } from '../../../test-utils/vm/read-sleep-meta';
import { buildRefused } from '../../tables/refused';
import type { StopNotice, StopPart } from './types';

async function setupTest(
  parts: readonly { name: string; write: () => void }[],
  options: Pick<NonNullable<Parameters<typeof startTestImpd>[1]>, 'env' | 'wrapDatabase'> & {
    readonly stopParts?: readonly StopPart[];
  } = {},
) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const notices: { how: StopNotice['how']; guest: StopNotice['guest'] }[] = [];
  const { stopParts = [], ...harnessOptions } = options;

  const harness = await startTestImpd(stack, {
    ...harnessOptions,
    boundaries: {
      stopParts: [
        ...stopParts,
        ...parts.map<StopPart>((part) => ({
          name: part.name,
          hooks: {
            beforeStop: (target, notice) => {
              notices.push({ how: notice.how, guest: notice.guest });

              return Promise.resolve(async (joined) => {
                invariant(joined);

                await joinImpTransaction(harness.db, joined, (trx) =>
                  appendEvent(trx, {
                    kind: `sleep-note.${part.name}`,
                    targetId: target.id,
                    operationId: null,
                    at: harness.now(),
                    payload: notice.how,
                  }),
                );

                part.write();
              });
            },
          },
        })),
      ],
    },
  });

  const read = async (id: string, head: number) => {
    const row = await readImpById(harness.db, id);
    const [work] = await readOperationsOfKind(harness.db, 'vm.sleep');
    const log = await readEventsAfter(harness.db, { after: head, limit: 500 });

    invariant(log.kind === 'events');

    return {
      state: row?.state,
      step: work?.steps.find((step) => step.name === 'commitMemory')?.state,
      notes: log.events
        .filter((event) => event.kind.startsWith('sleep-note.'))
        .map((event) => event.kind.slice('sleep-note.'.length)),
    };
  };

  const createRunningImp = async (name: string) => {
    await harness.createTestImage('ubuntu');

    const imp = await createReadyImp(harness.client, { name });
    const head = await harness.db.log.readHead();

    return { ...imp, read: () => read(imp.id, head) };
  };

  return Object.assign(harness, { notices, createRunningImp });
}

test.each([
  {
    moment: 'before-commit',
    state: 'running',
    step: 'running',
    notes: [],
    notices: [
      { how: 'asked', guest: undefined },
      { how: 'asked', guest: null },
    ],
  },
  {
    moment: 'after-commit',
    state: 'sleeping',
    step: 'succeeded',
    notes: ['meter'],
    notices: [{ how: 'asked', guest: undefined }],
  },
] as const)('it commits asked sleep and its optional rows once when cut $moment', async (cut) => {
  const killer = buildOperationKiller({
    moment: cut.moment,
    stopAt: 1,
    step: { kind: 'vm.sleep', name: 'commitMemory' },
  });

  const ctx = await setupTest([{ name: 'meter', write: () => {} }], { wrapDatabase: killer.wrap });
  const imp = await ctx.createRunningImp('rowan');

  const sleeping = ctx.client.imps.sleep({ name: imp.name });

  ignoreRejection(sleeping, 'the daemon exits at the sleep commit');

  await Promise.race([killer.stopped, sleeping]);

  const interrupted = await imp.read();

  expect(interrupted).toStrictEqual({
    state: cut.state,
    step: cut.step,
    notes: [...cut.notes],
  });

  await ctx.restartImpd();
  await ctx.restartImpd();

  const recovered = await imp.read();

  expect(recovered).toStrictEqual({
    state: 'sleeping',
    step: 'succeeded',
    notes: ['meter'],
  });

  expect(ctx.notices).toStrictEqual([...cut.notices]);
});

test('it rolls back a throwing optional sleep callback and commits the others', async () => {
  const ctx = await setupTest([
    { name: 'counter', write: () => {} },
    {
      name: 'meter',
      write: () => {
        throw new Error('meter failed');
      },
    },
    { name: 'notes', write: () => {} },
  ]);

  const imp = await ctx.createRunningImp('rowan');
  const result = await ctx.client.imps.sleep({ name: imp.name });
  const saved = await imp.read();

  expect(result.state).toBe('sleeping');

  expect(saved).toStrictEqual({
    state: 'sleeping',
    step: 'succeeded',
    notes: ['counter', 'notes'],
  });

  expect(ctx.logs).toContainEqual(expect.stringContaining('could not write stop rows for meter'));
});

test('it commits optional rows when an idle imp sleeps', async () => {
  const ctx = await setupTest([{ name: 'meter', write: () => {} }]);
  const imp = await ctx.createRunningImp('rowan');

  const refusal = await ctx.imps.trySleep({
    id: imp.id,
    why: 'idle',
    lastUseMs: imp.lastActiveAt.getTime(),
  });

  const saved = await imp.read();

  expect(refusal).toBeNull();

  expect(saved).toStrictEqual({
    state: 'sleeping',
    step: 'succeeded',
    notes: ['meter'],
  });

  expect(ctx.notices).toStrictEqual([{ how: 'ifUnused', guest: undefined }]);
});

test('it leaves optional rows unwritten when idle sleep gives way to a request', async () => {
  const ctx = await setupTest([{ name: 'meter', write: () => {} }], {
    env: { IMP_SLEEP_MIN_GUEST_UPTIME_MS: '600000' },
  });

  const imp = await ctx.createRunningImp('rowan');

  ctx.fake.setGuestUptime(0);

  const sleeping = ctx.imps.trySleep({
    id: imp.id,
    why: 'idle',
    lastUseMs: imp.lastActiveAt.getTime(),
  });

  await waitFor(() => {
    expect(ctx.imps.isWaitingForYoungGuest(imp.id)).toBeTrue();
  });

  const request = await ctx.imps.openGuest(
    { kind: 'name', name: imp.name },
    { countAs: 'proxy', mode: 'wake', isRequest: true },
  );

  onTestFinished(request.end);

  const refusal = await sleeping;
  const saved = await imp.read();

  expect(refusal).toStrictEqual(buildRefused('BUSY', 'It was in use when it was due to sleep.'));
  expect(saved).toStrictEqual({ state: 'running', step: undefined, notes: [] });
  expect(ctx.notices).toStrictEqual([{ how: 'ifUnused', guest: undefined }]);
});

test('it commits optional rows when shutdown puts an imp to sleep', async () => {
  const ctx = await setupTest([{ name: 'meter', write: () => {} }]);
  const imp = await ctx.createRunningImp('rowan');

  await ctx.imps.sleepAllImps();

  const saved = await imp.read();

  expect(saved).toStrictEqual({
    state: 'sleeping',
    step: 'succeeded',
    notes: ['meter'],
  });

  expect(ctx.notices).toStrictEqual([{ how: 'shutdown', guest: undefined }]);
});

test('it commits healthy sleep rows when a replayed optional hook returns an undeclared refusal', async () => {
  const killer = buildOperationKiller({
    moment: 'before-commit',
    stopAt: 1,
    step: { kind: 'vm.sleep', name: 'commitMemory' },
  });

  const ctx = await setupTest([{ name: 'meter', write: () => {} }], {
    wrapDatabase: killer.wrap,
    stopParts: [
      {
        name: 'refuser',
        hooks: {
          beforeStop: (_imp, notice) => {
            const refusal = { kind: 'refused', code: 'BUSY', message: 'still busy' } as const;
            const answer = notice.guest === null ? refusal : null;

            return Promise.resolve(answer);
          },
        },
      },
    ],
  });

  const imp = await ctx.createRunningImp('rowan');

  const sleeping = ctx.client.imps.sleep({ name: imp.name });

  ignoreRejection(sleeping, 'the daemon exits at the sleep commit');

  await Promise.race([killer.stopped, sleeping]);

  expect(ctx.fake.alive.size).toBe(0);

  await ctx.restartImpd();
  await ctx.restartImpd();

  const recovered = await imp.read();

  expect(recovered).toStrictEqual({ state: 'sleeping', step: 'succeeded', notes: ['meter'] });
  expect(ctx.logs).toContainEqual(expect.stringContaining('undeclared stop refusal BUSY'));
});

test('it preserves a committed sleep when unlink fails and retries group cleanup at startup', async () => {
  const ctx = await setupTest([{ name: 'meter', write: () => {} }]);
  const imp = await ctx.createRunningImp('rowan');

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const held = ctx.fake.holdCall('removeJail', 'before');
  const cleanupCount = ctx.fake.removedJails.length;

  onTestFinished(held.release);

  const sleeping = ctx.client.imps.sleep({ name: imp.name });
  const outcome = toSettledResult(sleeping);

  await Promise.race([held.reached, sleeping]);

  const savedGroup = `${paths.groupFile}.saved`;

  await rename(paths.groupFile, savedGroup);
  await mkdir(paths.groupFile);

  held.release();

  const reply = await outcome;
  const saved = await imp.read();
  const memory = await readSleepMeta(ctx.db, imp.id);

  await rmdir(paths.groupFile);
  await rename(savedGroup, paths.groupFile);

  expect(reply).toMatchObject({ status: 'fulfilled', value: { state: 'sleeping' } });
  expect(saved).toStrictEqual({ state: 'sleeping', step: 'succeeded', notes: ['meter'] });
  expect(memory).not.toBeNull();
  expect(ctx.logs).toContainEqual(expect.stringContaining('could not clean up VM group'));

  await ctx.restartImpd();

  const recovered = await imp.read();
  const recoveredMemory = await readSleepMeta(ctx.db, imp.id);

  expect(existsSync(paths.groupFile)).toBeFalse();
  expect(ctx.fake.removedJails.slice(cleanupCount)).toStrictEqual([imp.id, imp.id]);
  expect(recovered).toStrictEqual(saved);
  expect(recoveredMemory).toStrictEqual(memory);
});
