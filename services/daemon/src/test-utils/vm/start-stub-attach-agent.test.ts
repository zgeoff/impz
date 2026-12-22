import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { create } from '@bufbuild/protobuf';
import {
  ErrorResponseSchema,
  FRAME_TYPES,
  PingSchema,
  StartedSchema,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import { openAttachStream } from '../../vm/agent-client/exec-stream';
import { sendPing } from '../../vm/agent-client/send-agent-request';
import { dialStubAgent } from './dial-stub-agent';
import { startStubAttachAgent } from './start-stub-attach-agent';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'stub-attach-agent-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  return { directoryPath: directory, stack };
}

test('it reports its boot and a 0.15.0 agent in its ping', async () => {
  const ctx = await setupTest();

  const path = join(ctx.directoryPath, 'v.sock');

  await startStubAttachAgent(path, { bootId: 'boot-a', stack: ctx.stack });

  const ping = await sendPing(dialStubAgent(path));

  expect(ping).toStrictEqual(create(PingSchema, { ok: true, version: '0.15.0', bootId: 'boot-a' }));
});

test('it answers a session request with the first reply, and keeps a stream open', async () => {
  const ctx = await setupTest();

  const path = join(ctx.directoryPath, 'v.sock');

  await startStubAttachAgent(path, {
    bootId: 'boot-a',
    replies: [
      { frame: encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 }), isEnd: false },
    ],
    stack: ctx.stack,
  });

  const stream = await openAttachStream(dialStubAgent(path), { session: 'main' });

  ctx.stack.defer(() => {
    stream.close();
  });

  expect(stream.pid).toBe(9);
});

test('it answers the next session request with the next reply, and ends its connection', async () => {
  const ctx = await setupTest();

  const path = join(ctx.directoryPath, 'v.sock');

  await startStubAttachAgent(path, {
    bootId: 'boot-a',
    replies: [
      { frame: encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 }), isEnd: false },
      {
        frame: encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, {
          error: { code: 'NO_SESSION', message: 'no session "main"' },
        }),
        isEnd: true,
      },
    ],
    stack: ctx.stack,
  });

  const first = await openAttachStream(dialStubAgent(path), { session: 'main' });

  ctx.stack.defer(() => {
    first.close();
  });

  await expect(openAttachStream(dialStubAgent(path), { session: 'main' })).rejects.toMatchObject({
    code: 'NO_SESSION',
  });
});

test('it ends the connection of a session request past its last reply', async () => {
  const ctx = await setupTest();

  const path = join(ctx.directoryPath, 'v.sock');

  await startStubAttachAgent(path, { bootId: 'boot-a', stack: ctx.stack });

  await expect(openAttachStream(dialStubAgent(path), { session: 'main' })).rejects.toThrow();
});

test('it lists the ops of the requests it got', async () => {
  const ctx = await setupTest();

  const path = join(ctx.directoryPath, 'v.sock');

  const agent = await startStubAttachAgent(path, { bootId: 'boot-a', stack: ctx.stack });

  await sendPing(dialStubAgent(path));

  await expect(openAttachStream(dialStubAgent(path), { session: 'main' })).rejects.toThrow();

  expect(agent.readOps()).toStrictEqual(['ping', 'session.attach']);
});

test('it stops listening once its stack is released', async () => {
  const ctx = await setupTest();

  const path = join(ctx.directoryPath, 'v.sock');

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  await startStubAttachAgent(path, { bootId: 'boot-a', stack });

  await stack.disposeAsync();

  await expect(sendPing(dialStubAgent(path))).rejects.toThrow();
});
