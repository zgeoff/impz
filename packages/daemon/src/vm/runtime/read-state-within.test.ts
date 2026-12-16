import { expect, test } from 'bun:test';
import { buildAdvancingClock } from '@impz/shared/test-utils/build-advancing-clock';
import { createFakeClock } from '@zgeoff/testing/clock';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import type { InstanceState } from '../backends/firecracker/firecracker-client';
import { readStateWithin } from './read-state-within';

function setupTest(states: readonly (InstanceState | null)[]) {
  const clock = createFakeClock({ startMs: 1000 });
  const reads: number[] = [];
  const paths = buildTestVmPaths('/tmp/imp-state-within', 'i1');

  const runner = {
    readVmState: () => {
      reads.push(clock.now());

      return Promise.resolve(states[Math.min(reads.length, states.length) - 1] ?? null);
    },
  };

  return { clock, paths, reads, runner, advancing: buildAdvancingClock(clock) };
}

test('#readStateWithin gives up once the clock passes the wait, with no real wait', async () => {
  const ctx = setupTest([null]);
  const startedAt = performance.now();

  const state = await readStateWithin(ctx.runner, ctx.paths, 10_000, ctx.advancing);

  expect({ state, reads: ctx.reads.length, waitedMs: ctx.clock.now() - 1000 }).toStrictEqual({
    state: null,
    reads: 41,
    waitedMs: 10_000,
  });

  expect(performance.now() - startedAt).toBeLessThan(2000);
});

test('#readStateWithin answers the first state the VM reports before the wait ends', async () => {
  const ctx = setupTest([null, null, 'Running']);

  const state = await readStateWithin(ctx.runner, ctx.paths, 10_000, ctx.advancing);

  expect({ state, reads: ctx.reads }).toStrictEqual({
    state: 'Running',
    reads: [1000, 1250, 1500],
  });
});
