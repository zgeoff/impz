import { expect, mock, test } from 'bun:test';
import { procedure } from '@impz/api/public';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { buildRefused } from '../core/tables/refused';
import { isEventStream } from './is-event-stream';
import { runPartProcedure } from './run-part-procedure';
import type { OpenCall, ShowRefusal } from './types';

function setupTest() {
  const request: OpenCall = {
    from: {
      listener: 'api',
      path: '/rpc/system/info',
      host: null,
      hasAuthorization: false,
      bearer: null,
      sessionCookies: [],
      takesCookies: true,
      isSameOrigin: true,
      isAmbientOrigin: true,
      isSecure: false,
      peerAddress: '127.0.0.1',
      inProcess: null,
    },
    signal: new AbortController().signal,
    setCookie: mock(() => {}),
  };

  const declaration = procedure({
    access: { on: 'none' },
    refusals: ['OFFLINE'],
    answersWithin: { seconds: 4 },
    whenCallerLeaves: 'goes on',
    canRepeat: false,
    onClaimedImp: 'names no imp',
  })
    .input(z.strictObject({}))
    .output(z.string());

  const refusals = new Map<string, ShowRefusal>();

  const run = (value: unknown) =>
    runPartProcedure(
      {
        procedure: { declaration, path: 'fruit.open', handle: mock(() => Promise.resolve(value)) },
        errors: { OFFLINE: {} },
        refusals,
        showRefusal: (refused) => refused,
        readCaller: (caller) => Promise.resolve(caller),
      },
      {},
      request,
    );

  return { run, refusals };
}

test('it returns an open procedure answer without asking for a caller', async () => {
  const ctx = setupTest();

  await expect(ctx.run('available')).resolves.toBe('available');
});

test('it sends the events of a stream, and ends it in the error of the refusal it returned', async () => {
  const ctx = setupTest();
  const next = mock().mockResolvedValueOnce({ done: false, value: 'picked' });

  next.mockResolvedValueOnce({ done: true, value: buildRefused('OFFLINE', 'Unavailable') });

  const events = await ctx.run({ next, [Symbol.asyncIterator]: mock() });

  invariant(isEventStream(events));

  const first = await events.next();

  expect(first).toStrictEqual({ done: false, value: 'picked' });

  await expect(events.next()).rejects.toMatchObject({ code: 'OFFLINE', message: 'Unavailable' });
});

test('it rejects error data that has no declared schema', async () => {
  const ctx = setupTest();

  await expect(ctx.run(buildRefused('OFFLINE', 'Unavailable', { node: 1 }))).rejects.toThrow(
    'unexpected data',
  );
});

test('it never tailors a refusal to a missing caller', async () => {
  const ctx = setupTest();

  ctx.refusals.set('OFFLINE', (refusal) => Promise.resolve(refusal));

  await expect(ctx.run(buildRefused('OFFLINE', 'Unavailable'))).rejects.toThrow('unknown caller');
});
