import { expect, test } from 'bun:test';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { askUntilAnswered } from './ask-until-answered';
import type { SendPeerResult } from './call-send-peer';

type Reply = SendPeerResult | 'lost';

function setupTest(
  replies: readonly (Reply | 'undialable' | 'aborted')[],
  isLapsed = false,
  isUndoable = false,
) {
  const calls: string[] = [];
  const waits: number[] = [];
  const queue = [...replies];

  const controller = new AbortController();

  const logs = captureImpdLogs();

  const deps = {
    call: (call: 'accept' | 'ask' | 'abort') => {
      calls.push(call);

      const reply = queue.shift();

      if (reply === 'undialable') {
        return Promise.resolve(null);
      }

      // the run is aborted while the call is under way, and the call ends with a dropped connection
      if (reply === 'aborted') {
        controller.abort();

        return Promise.reject(new Error('the connection dropped'));
      }

      if (reply === undefined || reply === 'lost') {
        return Promise.reject(new Error('the answer was lost'));
      }

      return Promise.resolve(reply);
    },
    wait: (durationMs: number) => {
      waits.push(durationMs);

      return Promise.resolve();
    },
    isLapsed: () => isLapsed,
    imp: 'dev',
    isUndoable: () => isUndoable,
    signal: controller.signal,
  };

  return { calls, waits, logs, deps };
}

test('it returns the outcome of the first accept', async () => {
  const ctx = setupTest([{ kind: 'answered', outcome: 'moved', phase: 'committed' }]);

  const outcome = await askUntilAnswered(ctx.deps, 'accept');

  expect({ outcome, calls: ctx.calls }).toStrictEqual({ outcome: 'moved', calls: ['accept'] });
});

test('it asks after a lost accept answer, and acts on the outcome that the ask names', async () => {
  const ctx = setupTest(['lost', { kind: 'answered', outcome: 'aborted', phase: 'fetched' }]);

  const outcome = await askUntilAnswered(ctx.deps, 'accept');

  expect({ outcome, calls: ctx.calls, waits: ctx.waits }).toStrictEqual({
    outcome: 'aborted',
    calls: ['accept', 'ask'],
    waits: [1000],
  });
});

test('it accepts again when an ask finds no outcome', async () => {
  const ctx = setupTest([
    'lost',
    { kind: 'answered', outcome: null, phase: 'fetched' },
    { kind: 'answered', outcome: 'moved', phase: 'committed' },
  ]);

  const outcome = await askUntilAnswered(ctx.deps, 'accept');

  expect({ outcome, calls: ctx.calls }).toStrictEqual({
    outcome: 'moved',
    calls: ['accept', 'ask', 'accept'],
  });
});

test('it backs off from 1 s, doubling to 60 s', async () => {
  const ctx = setupTest([
    ...Array.from<Reply>({ length: 8 }).fill('lost'),
    { kind: 'answered', outcome: 'moved', phase: 'committed' },
  ]);

  await askUntilAnswered(ctx.deps, 'ask');

  expect(ctx.waits).toStrictEqual([1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000]);
});

test('it keeps asking after a signed no-such-ticket before the ticket has lapsed', async () => {
  const ctx = setupTest([
    { kind: 'refused', status: 401, isNoSuchTicket: true },
    { kind: 'answered', outcome: 'moved', phase: 'committed' },
  ]);

  const outcome = await askUntilAnswered(ctx.deps, 'ask');

  expect({ outcome, calls: ctx.calls }).toStrictEqual({ outcome: 'moved', calls: ['ask', 'ask'] });
});

test('it takes a signed no-such-ticket after the ticket has lapsed as aborted', async () => {
  const ctx = setupTest([{ kind: 'refused', status: 401, isNoSuchTicket: true }], true);

  const outcome = await askUntilAnswered(ctx.deps, 'ask');

  expect(outcome).toBe('aborted');
});

test('it keeps asking after any other refusal, even a lapsed ticket', async () => {
  const ctx = setupTest(
    [
      { kind: 'refused', status: 401, isNoSuchTicket: false },
      { kind: 'refused', status: 403, isNoSuchTicket: false },
      { kind: 'answered', outcome: 'moved', phase: 'committed' },
    ],
    true,
  );

  const outcome = await askUntilAnswered(ctx.deps, 'ask');

  expect(outcome).toBe('moved');
});

test('it repeats an abort whose answer was lost, and asks between the tries, until aborted', async () => {
  const ctx = setupTest([
    'lost',
    { kind: 'answered', outcome: null, phase: 'fetched' },
    { kind: 'answered', outcome: 'aborted', phase: 'fetched' },
  ]);

  const outcome = await askUntilAnswered(ctx.deps, 'abort');

  expect({ outcome, calls: ctx.calls }).toStrictEqual({
    outcome: 'aborted',
    calls: ['abort', 'ask', 'abort'],
  });
});

test('it accepts again when the ask of a resumed wait is refused on a ticket that is not fetched', async () => {
  const ctx = setupTest([
    { kind: 'refused', status: 403, isNoSuchTicket: false },
    { kind: 'answered', outcome: 'moved', phase: 'committed' },
  ]);

  const outcome = await askUntilAnswered(ctx.deps, 'ask');

  expect({ outcome, calls: ctx.calls }).toStrictEqual({
    outcome: 'moved',
    calls: ['ask', 'accept'],
  });
});

test('it aborts again when the ask of a wait that began with an abort is refused', async () => {
  const ctx = setupTest([
    'lost',
    { kind: 'refused', status: 403, isNoSuchTicket: false },
    { kind: 'answered', outcome: 'aborted', phase: 'fetched' },
  ]);

  const outcome = await askUntilAnswered(ctx.deps, 'abort');

  expect({ outcome, calls: ctx.calls }).toStrictEqual({
    outcome: 'aborted',
    calls: ['abort', 'ask', 'abort'],
  });
});

test('it refuses with an error when the sender cannot be dialed and no call may have reached it', async () => {
  const ctx = setupTest(['undialable'], false, true);
  const asking = askUntilAnswered(ctx.deps, 'accept');

  await expect(asking).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

  await Promise.allSettled([asking]);

  expect(ctx.calls).toStrictEqual(['accept']);
});

test('it keeps waiting when the sender cannot be dialed after a call may have reached it', async () => {
  const ctx = setupTest(['undialable', { kind: 'answered', outcome: 'moved', phase: 'committed' }]);

  const outcome = await askUntilAnswered(ctx.deps, 'ask');

  expect({ outcome, calls: ctx.calls }).toStrictEqual({ outcome: 'moved', calls: ['ask', 'ask'] });
});

test('it ends with the call’s error and logs no failure when its run is aborted during the call', async () => {
  const ctx = setupTest(['aborted']);
  const asking = askUntilAnswered(ctx.deps, 'accept');

  await expect(asking).rejects.toThrow('the connection dropped');

  await Promise.allSettled([asking]);

  expect({ calls: ctx.calls, logs: ctx.logs }).toStrictEqual({ calls: ['accept'], logs: [] });
});
