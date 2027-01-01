import { expect, mock, test } from 'bun:test';
import { buildRefused } from '@impz/daemon/host/core/refused';
import type { ImpID } from '@impz/daemon/host/core/types';
import { toTagged } from '@zgeoff/std';
import { buildProgramOpens } from './build-program-opens';

type OpenProgram = Parameters<typeof buildProgramOpens>[0]['openProgram'];

function setupTest() {
  const ids = new Map([['dev', 'imp-dev']]);

  const openProgram = mock<OpenProgram>(() =>
    Promise.resolve(buildRefused('MOVING', 'Held by another operation.', { imp: 'dev' })),
  );

  const opens = buildProgramOpens({
    openProgram,
    readImpID: (name) => Promise.resolve(ids.get(name)),
  });

  return { opens, openProgram };
}

test.each([
  { request: {}, kind: 'program' },
  { request: { session: 'main' }, kind: 'session' },
  { request: { outer: true }, kind: 'agent' },
  { request: { outer: true, session: 'main' }, kind: 'agent' },
] as const)('it opens $request as a $kind, and throws the refusal', async (row) => {
  const ctx = setupTest();
  const request = { ...row.request, argv: ['true'], tty: false };

  await expect(ctx.opens.openExec('dev', request)).rejects.toMatchObject({
    code: 'MOVING',
    message: 'Held by another operation.',
    data: { imp: 'dev' },
  });

  expect(ctx.openProgram.mock.calls).toStrictEqual([
    [
      toTagged<ImpID>('imp-dev'),
      expect.any(Function),
      {
        start: { kind: row.kind, request },
        wakes: true,
        needsSetUp: false,
        signal: expect.any(AbortSignal),
      },
    ],
  ]);
});

test('it opens an attach that wakes nothing and requires the broker', async () => {
  const ctx = setupTest();
  const request = { session: 'main', wake: false, require: ['broker' as const] };

  await expect(ctx.opens.openAttach('dev', request)).rejects.toMatchObject({ code: 'MOVING' });

  expect(ctx.openProgram.mock.calls).toStrictEqual([
    [
      toTagged<ImpID>('imp-dev'),
      expect.any(Function),
      {
        start: { kind: 'attach', request },
        wakes: false,
        needsSetUp: true,
        signal: expect.any(AbortSignal),
      },
    ],
  ]);
});

test('it opens the imp of an earlier read, with its check and its signal', async () => {
  const ctx = setupTest();

  const call = {
    id: 'imp-before',
    by: () => Promise.resolve(null),
    signal: new AbortController().signal,
  };

  const request = { argv: ['true'], tty: false };

  await expect(ctx.opens.openExec('dev', request, call)).rejects.toMatchObject({ code: 'MOVING' });

  expect(ctx.openProgram.mock.calls).toStrictEqual([
    [
      toTagged<ImpID>('imp-before'),
      call.by,
      {
        start: { kind: 'program', request },
        wakes: true,
        needsSetUp: false,
        signal: call.signal,
      },
    ],
  ]);
});

test('it opens nothing for a name that no imp has', async () => {
  const ctx = setupTest();

  await expect(ctx.opens.openExec('other', { argv: ['true'], tty: false })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    message: 'imp other not found',
  });

  expect(ctx.openProgram).not.toHaveBeenCalled();
});
