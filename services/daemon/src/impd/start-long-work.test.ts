import { expect, test } from 'bun:test';
import { createFakeClock } from '@zgeoff/testing/clock';
import { createTestBackground } from '../test-utils/platform/create-test-background';
import { startLongWork } from './start-long-work';

function setupTest() {
  return { clock: createFakeClock(), background: createTestBackground() };
}

test('it hands claims to their owners only once the cut work has the turns of its imps', async () => {
  const ctx = setupTest();
  const turns = Promise.withResolvers<void>();
  const calls: string[] = [];

  const starting = startLongWork(
    ctx,
    {
      begin: (step) => {
        calls.push(step);
      },
      stopping: new AbortController().signal,
    },
    {
      imps: {
        resumeOpenWork: () => {
          calls.push('- resume the cut work');

          return turns.promise;
        },
      },
    },
    {
      recoverClaims: () => {
        calls.push('- recover the claims');

        return Promise.resolve();
      },
    },
  );

  const beforeTurns = [...calls];

  turns.resolve();

  await starting;

  expect({ beforeTurns, calls }).toStrictEqual({
    beforeTurns: ['long-work', '- resume the cut work'],
    calls: ['long-work', '- resume the cut work', 'claims', '- recover the claims'],
  });
});
