import { expect, test } from 'bun:test';
import { buildMockWakeParams } from '../../test-utils/vm/build-mock-wake-params';
import { buildStubWakeDependencies } from '../../test-utils/vm/build-stub-wake-dependencies';
import { admitRecoveredWake } from './admit-recovered-wake';
import type { WakeDependencies } from './types';

function setupTest(overrides: Partial<WakeDependencies> = {}) {
  const calls: string[] = [];

  return {
    calls,
    wake: buildStubWakeDependencies({
      admitImp: (impID) => {
        calls.push(`admit ${impID}`);

        return Promise.resolve();
      },
      requireStart: (impID) => {
        calls.push(`ask ${impID}`);

        return Promise.resolve();
      },
      spendMemory: (_impID, artifactID) => {
        calls.push(`spend ${artifactID}`);

        return Promise.resolve();
      },
      restoreMemory: (_impID, artifactID) => {
        calls.push(`restore ${artifactID}`);

        return Promise.resolve();
      },
      ...overrides,
    }),
  };
}

test.each([
  { step: 'launch', expected: ['admit imp-1', 'ask imp-1'] },
  { step: 'loadMemory', expected: ['admit imp-1', 'ask imp-1'] },
  { step: 'resume', expected: ['admit imp-1', 'ask imp-1', 'spend sl-1'] },
] as const)('it asks the parts again before the step $step runs its guest', async (row) => {
  const ctx = setupTest();

  await admitRecoveredWake(ctx.wake, buildMockWakeParams(), new AbortController().signal, row.step);

  expect(ctx.calls).toStrictEqual([...row.expected]);
});

test('it gives the imp its memory back when a part refuses the resume', async () => {
  const ctx = setupTest({ requireStart: () => Promise.reject(new Error('no traffic')) });

  const admitted = admitRecoveredWake(
    ctx.wake,
    buildMockWakeParams(),
    new AbortController().signal,
    'resume',
  );

  await expect(admitted).rejects.toThrow('no traffic');

  expect(ctx.calls).toStrictEqual(['admit imp-1', 'restore sl-1']);
});

test('it admits no recovered restore of a boot template', async () => {
  const ctx = setupTest();

  const admitted = admitRecoveredWake(
    ctx.wake,
    buildMockWakeParams({ template: { placeholderPath: '/placeholder' } }),
    new AbortController().signal,
    'launch',
  );

  await expect(admitted).rejects.toThrow('lost its memory grant');

  expect(ctx.calls).toStrictEqual([]);
});
