import { expect, test } from 'bun:test';
import { buildAdvancingClock } from '@impz/shared/test-utils/build-advancing-clock';
import { toSettledResult } from '@zgeoff/std';
import { createFakeClock } from '@zgeoff/testing/clock';
import type { InspectResult } from './pick-inspect-step';
import { readJoinedTag } from './read-joined-tag';

function setupTest() {
  const clock = createFakeClock();
  const reads: string[] = [];
  const lines: string[] = [];

  // the registry's answers to the reads, in order
  const answers: InspectResult[] = [];

  return {
    clock,
    reads,
    lines,
    answers,
    deps: {
      inspect: (taggedImage: string, args: readonly string[]) => {
        reads.push([taggedImage, ...args].join(' '));

        return Promise.resolve(
          answers.shift() ?? { exitCode: 1, stdout: '', stderr: 'no answer left\n' },
        );
      },
      sleep: buildAdvancingClock(clock).sleep,
      log: (line: string) => {
        lines.push(line);
      },
    },
  };
}

test('it reads the tag again 5 s after the registry answers "not found", and returns the output', async () => {
  const ctx = setupTest();

  ctx.answers.push(
    { exitCode: 1, stdout: '', stderr: 'ERROR: ghcr.io/zgeoff/imp-base:2.0.1: not found\n' },
    { exitCode: 0, stdout: 'sha256:abc\n', stderr: '' },
  );

  const stdout = await readJoinedTag(ctx.deps, 'ghcr.io/zgeoff/imp-base:2.0.1', ['--raw']);

  expect({
    stdout,
    reads: ctx.reads,
    delays: ctx.clock.delays,
    lines: ctx.lines,
  }).toStrictEqual({
    stdout: 'sha256:abc\n',
    reads: ['ghcr.io/zgeoff/imp-base:2.0.1 --raw', 'ghcr.io/zgeoff/imp-base:2.0.1 --raw'],
    delays: [5000],
    lines: ['::warning::try 1 of 6 to read ghcr.io/zgeoff/imp-base:2.0.1 found no tag yet'],
  });
});

test('it stops after six reads when the registry keeps answering "not found"', async () => {
  const miss = {
    exitCode: 1,
    stdout: '',
    stderr: 'ERROR: ghcr.io/zgeoff/imp-base:2.0.1: not found\n',
  };

  const ctx = setupTest();

  ctx.answers.push(miss, miss, miss, miss, miss, miss, miss);

  const settled = await toSettledResult(
    readJoinedTag(ctx.deps, 'ghcr.io/zgeoff/imp-base:2.0.1', ['--raw']),
  );

  expect({ settled, reads: ctx.reads.length, delays: ctx.clock.delays }).toStrictEqual({
    settled: {
      status: 'rejected',
      reason: new Error(
        'cannot read ghcr.io/zgeoff/imp-base:2.0.1 after the join: try 6 exited 1: ERROR: ghcr.io/zgeoff/imp-base:2.0.1: not found',
      ),
    },
    reads: 6,
    delays: [5000, 5000, 5000, 5000, 5000],
  });
});
