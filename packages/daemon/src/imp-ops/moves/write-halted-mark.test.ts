import { expect, mock, test } from 'bun:test';
import type { MovePlan } from '@impz/api';
import { writeHaltedMark } from './write-halted-mark';

function setupTest() {
  const plan: MovePlan = { bytes: 10, checkpoints: 0, warm: null };

  const deps = {
    imps: {
      endForcedLeases: mock(() => Promise.resolve()),
      requireRunningImp: mock(() => Promise.resolve()),
    },
  };

  return {
    plan,
    deps,
    removeMark: mock(() => Promise.resolve()),
  };
}

test('it writes the mark, noting that the move halted a running imp, and starts nothing', async () => {
  const ctx = setupTest();
  const marks: boolean[] = [];

  const writeMark = (isHalted: boolean) => {
    marks.push(isHalted);

    return Promise.resolve(ctx.plan);
  };

  const plan = await writeHaltedMark(ctx.deps, {
    imp: { state: 'running', name: 'dev' },
    stopped: 'the stopped imp',
    force: false,
    writeMark,
    removeMark: ctx.removeMark,
  });

  expect(plan).toStrictEqual(ctx.plan);
  expect(marks).toStrictEqual([true]);
  expect(ctx.deps.imps.requireRunningImp).not.toHaveBeenCalled();
});

test('it ends the leases of the imp when the move is forced', async () => {
  const ctx = setupTest();
  const stopped = 'the stopped imp';

  await writeHaltedMark(ctx.deps, {
    imp: { state: 'running', name: 'dev' },
    stopped,
    force: true,
    writeMark: () => Promise.resolve(ctx.plan),
    removeMark: ctx.removeMark,
  });

  expect(ctx.deps.imps.endForcedLeases).toHaveBeenCalledExactlyOnceWith(stopped);
});

test('it takes the mark off and starts an imp that the move halted when the mark fails', async () => {
  const ctx = setupTest();
  const stopped = 'the stopped imp';

  const marking = writeHaltedMark(ctx.deps, {
    imp: { state: 'running', name: 'dev' },
    stopped,
    force: false,
    writeMark: () => Promise.reject(new Error('the mark failed')),
    removeMark: ctx.removeMark,
  });

  expect(marking).rejects.toThrow('the mark failed');

  await Promise.allSettled([marking]);

  expect(ctx.removeMark).toHaveBeenCalledOnce();
  expect(ctx.deps.imps.requireRunningImp).toHaveBeenCalledExactlyOnceWith(stopped);
});

test('it starts no imp that the move did not halt when the mark fails', async () => {
  const ctx = setupTest();

  const marking = writeHaltedMark(ctx.deps, {
    imp: { state: 'stopped', name: 'dev' },
    stopped: 'the stopped imp',
    force: false,
    writeMark: () => Promise.reject(new Error('the mark failed')),
    removeMark: ctx.removeMark,
  });

  expect(marking).rejects.toThrow('the mark failed');

  await Promise.allSettled([marking]);

  expect(ctx.deps.imps.requireRunningImp).not.toHaveBeenCalled();
});
