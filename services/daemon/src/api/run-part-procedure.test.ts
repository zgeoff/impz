import { expect, mock, test } from 'bun:test';
import { procedure } from '@impz/api/public';
import * as z from 'zod';
import { buildRefused } from '../core/tables/refused';
import { runPartProcedure } from './run-part-procedure';
import type { OpenCall, ShowRefusal } from './types';

function setupTest() {
  const request: OpenCall = {
    from: {
      listener: 'api',
      bearer: null,
      sessionCookies: [],
      takesCookies: true,
      isSameOrigin: true,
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
