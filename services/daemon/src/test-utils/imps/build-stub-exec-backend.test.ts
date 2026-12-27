import { expect, test } from 'bun:test';
import { buildStubAgentExecStream } from '../vm/build-stub-agent-exec-stream';
import { buildStubExecBackend } from './build-stub-exec-backend';

test('it opens an exec to the stream it was given, in the imp of ID imp- and the name, and records the open', async () => {
  const fake = buildStubAgentExecStream();
  const stub = buildStubExecBackend({ exec: fake.stream });

  const stream = await stub.backend.openExec('dev', { argv: ['sh'], tty: true }, 'outer-exec');

  expect(stream).toStrictEqual({ ...fake.stream, impId: 'imp-dev', name: 'dev' });

  expect(stub.opens).toStrictEqual([
    { kind: 'exec', name: 'dev', request: { argv: ['sh'], tty: true }, feature: 'outer-exec' },
  ]);
});

test('it rejects an exec with the error it was given', async () => {
  const stub = buildStubExecBackend({ exec: new Error('dev is stopped') });

  await expect(
    stub.backend.openExec('dev', { argv: ['sh'], tty: false }),
  ).rejects.toThrowWithMessage(Error, 'dev is stopped');
});

test('it rejects an exec it was given nothing for as INVALID_STATE for a stopped imp', async () => {
  const stub = buildStubExecBackend();

  await expect(stub.backend.openExec('dev', { argv: ['sh'], tty: false })).rejects.toMatchObject({
    code: 'INVALID_STATE',
    message: 'cannot attach without a wake to an imp that is stopped (allowed: running)',
    data: { state: 'stopped', allowed: ['running'], coldBoots: [] },
  });
});

test('it opens an attach to the stream it was given and records the open', async () => {
  const fake = buildStubAgentExecStream({ session: 'main' });
  const stub = buildStubExecBackend({ attach: fake.stream });

  const stream = await stub.backend.openAttach('dev', { session: 'main' });

  expect(stream).toStrictEqual({ ...fake.stream, impId: 'imp-dev', name: 'dev' });
  expect(stub.opens).toStrictEqual([{ kind: 'attach', name: 'dev', request: { session: 'main' } }]);
});

test('it rejects an attach it was given nothing for as INVALID_STATE for a stopped imp', async () => {
  const stub = buildStubExecBackend();

  await expect(stub.backend.openAttach('dev', { session: 'main' })).rejects.toMatchObject({
    code: 'INVALID_STATE',
    message: 'cannot attach without a wake to an imp that is stopped (allowed: running)',
    data: { state: 'stopped', allowed: ['running'], coldBoots: [] },
  });
});

test('it records the signal supplied by the caller', async () => {
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });

  const controller = new AbortController();

  await stub.backend.openExec('pond', { argv: ['true'], tty: false }, undefined, {
    kind: 'name',
    name: 'pond',
    signal: controller.signal,
  });

  expect(stub.opens[0]?.target?.signal).toBe(controller.signal);
});
