import { expect, test } from 'bun:test';
import { runThroughSenderOutage } from './run-through-sender-outage';

function setupTest() {
  const clock = { nowMs: 0 };
  const attemptsAtMs: number[] = [];

  return {
    attemptsAtMs,
    parts: {
      now: () => clock.nowMs,
      wait: (durationMs: number) => {
        clock.nowMs += durationMs;

        return Promise.resolve();
      },
    },

    // fails its first calls with a reset connection, then answers
    buildRun: (failures: number) => () => {
      attemptsAtMs.push(clock.nowMs);

      if (attemptsAtMs.length <= failures) {
        return Promise.reject(Object.assign(new TypeError('ECONNRESET'), { code: 'ECONNRESET' }));
      }

      return Promise.resolve('fetched');
    },
  };
}

test('#runThroughSenderOutage answers once a call gets through after two outages', async () => {
  const ctx = setupTest();
  const row = { id: 'ticket', name: 'dev', stream_by: 60_000 };
  const answer = runThroughSenderOutage(ctx, row, new AbortController().signal, ctx.buildRun(2));

  await expect(answer).resolves.toBe('fetched');
});

test('#runThroughSenderOutage makes no call once its wait passes the deadline', async () => {
  const ctx = setupTest();
  const row = { id: 'ticket', name: 'dev', stream_by: 1 };
  const answer = runThroughSenderOutage(ctx, row, new AbortController().signal, ctx.buildRun(1));

  const thrown = await answer.catch((error: unknown) => error);

  expect(thrown).toMatchObject({ code: 'ECONNRESET' });
  expect(ctx.attemptsAtMs).toStrictEqual([0]);
});

test('#runThroughSenderOutage throws an error that is no outage at once', async () => {
  const ctx = setupTest();
  const row = { id: 'ticket', name: 'dev', stream_by: 60_000 };

  const answer = runThroughSenderOutage(ctx, row, new AbortController().signal, () =>
    Promise.reject(new Error('the answer carries no signature')),
  );

  await expect(answer).rejects.toThrowWithMessage(Error, 'the answer carries no signature');
});

test('#runThroughSenderOutage throws the outage once its signal aborts', async () => {
  const ctx = setupTest();
  const row = { id: 'ticket', name: 'dev', stream_by: 60_000 };

  const controller = new AbortController();

  controller.abort();

  const answer = runThroughSenderOutage(ctx, row, controller.signal, ctx.buildRun(5));

  const thrown = await answer.catch((error: unknown) => error);

  expect(thrown).toMatchObject({ code: 'ECONNRESET' });
  expect(ctx.attemptsAtMs).toStrictEqual([0]);
});
