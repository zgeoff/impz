import { expect, test } from 'bun:test';
import type { OpenGuestProgram } from '../../services/programs/types';
import { buildProgramOpens } from './build-program-opens';

type Opening = Parameters<OpenGuestProgram>[0];

function setupTest() {
  const openings: Opening[] = [];

  const opens = buildProgramOpens((opening) => {
    openings.push(opening);

    return Promise.reject(new Error('no guest'));
  });

  return { opens, openings };
}

test.each([
  { request: {}, kind: 'program' },
  { request: { session: 'main' }, kind: 'session' },
  { request: { outer: true }, kind: 'agent' },
  { request: { outer: true, session: 'main' }, kind: 'agent' },
] as const)('it opens $request as a $kind', async (row) => {
  const ctx = setupTest();
  const request = { ...row.request, argv: ['true'], tty: false };

  await expect(ctx.opens.openExec('dev', request, 'ssh')).rejects.toThrow('no guest');

  expect(ctx.openings).toStrictEqual([
    {
      target: { kind: 'name', name: 'dev' },
      start: { kind: row.kind, request, feature: 'ssh' },
      wakes: true,
      needsSetUp: false,
    },
  ]);
});

test('it opens an attach that wakes nothing and requires the broker', async () => {
  const ctx = setupTest();
  const request = { session: 'main', wake: false, require: ['broker' as const] };

  await expect(ctx.opens.openAttach('dev', request)).rejects.toThrow('no guest');

  expect(ctx.openings).toStrictEqual([
    {
      target: { kind: 'name', name: 'dev' },
      start: { kind: 'attach', request },
      wakes: false,
      needsSetUp: true,
    },
  ]);
});
