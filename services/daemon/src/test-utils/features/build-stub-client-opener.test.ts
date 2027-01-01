import { expect, test } from 'bun:test';
import { toTagged } from '@zgeoff/std';
import { buildRefused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import { buildStubAgentExecStream } from '../vm/build-stub-agent-exec-stream';
import { buildStubClientOpener } from './build-stub-client-opener';

test('it opens the stream it was given in the imp of ID imp- and the name, and records the open', async () => {
  const fake = buildStubAgentExecStream();
  const stub = buildStubClientOpener(fake.stream);

  const opening = {
    name: 'dev',
    start: { kind: 'program', request: { argv: ['sh'], tty: true } },
    wakes: true,
    needsSetUp: false,
    signal: new AbortController().signal,
  } as const;

  const stream = await stub.deps.open(opening);

  expect(stream).toStrictEqual({ ...fake.stream, impID: toTagged<ImpID>('imp-dev'), name: 'dev' });
  expect(stub.opens).toStrictEqual([opening]);
});

test('it answers the refusal it was given', async () => {
  const refused = buildRefused('MOVING', 'the imp moves');
  const stub = buildStubClientOpener(refused);

  const answer = await stub.deps.open({
    name: 'dev',
    start: { kind: 'attach', request: { session: 'main' } },
    wakes: true,
    needsSetUp: false,
    signal: new AbortController().signal,
  });

  expect(answer).toStrictEqual(refused);
});

test('it rejects with the error it was given', async () => {
  const stub = buildStubClientOpener(new Error('the socket broke'));

  await expect(
    stub.deps.open({
      name: 'dev',
      start: { kind: 'attach', request: { session: 'main' } },
      wakes: true,
      needsSetUp: false,
      signal: new AbortController().signal,
    }),
  ).rejects.toThrowWithMessage(Error, 'the socket broke');
});

test('it refuses as for a stopped imp when it was given nothing', async () => {
  const stub = buildStubClientOpener();

  const answer = await stub.deps.open({
    name: 'dev',
    start: { kind: 'attach', request: { session: 'main' } },
    wakes: false,
    needsSetUp: false,
    signal: new AbortController().signal,
  });

  expect(answer).toMatchObject({
    code: 'INVALID_STATE',
    data: { state: 'stopped', allowed: ['running'], coldBoots: [] },
  });
});
