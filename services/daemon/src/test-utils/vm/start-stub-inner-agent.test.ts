import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { create } from '@bufbuild/protobuf';
import { ActivitySchema, PingSchema } from '@impz/agent-protocol';
import { sendActivity, sendAgentRequest, sendPing } from '../../vm/agent-client/send-agent-request';
import { dialStubAgent } from './dial-stub-agent';
import { startStubInnerAgent } from './start-stub-inner-agent';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'stub-inner-agent-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  return { directoryPath: directory, stack };
}

test('it reports the inner container it was given in its ping', async () => {
  const ctx = await setupTest();

  const path = join(ctx.directoryPath, 'v.sock');

  await startStubInnerAgent(path, {
    inner: { up: false, restarts: 2, lastError: 'exit status 1' },
    stack: ctx.stack,
  });

  const ping = await sendPing(dialStubAgent(path));

  expect(ping).toStrictEqual(
    create(PingSchema, {
      ok: true,
      version: '0.18.0',
      inner: { up: false, restarts: 2, lastError: 'exit status 1' },
    }),
  );
});

test('it writes an inner container’s zero fields, as the agent does', async () => {
  const ctx = await setupTest();

  const path = join(ctx.directoryPath, 'v.sock');

  await startStubInnerAgent(path, { inner: { up: false, restarts: 0 }, stack: ctx.stack });

  const response = await sendAgentRequest(dialStubAgent(path), { op: 'ping' });

  expect(response).toStrictEqual({
    ok: true,
    version: '0.18.0',
    inner: { up: false, restarts: 0 },
    boot_steps: [],
  });
});

test('it answers the activity with no connections and no sessions', async () => {
  const ctx = await setupTest();

  const path = join(ctx.directoryPath, 'v.sock');

  await startStubInnerAgent(path, { inner: { up: true, restarts: 0 }, stack: ctx.stack });

  const activity = await sendActivity(dialStubAgent(path));

  expect(activity).toStrictEqual(
    create(ActivitySchema, { tcpEstablished: 0, execSessions: 0, load1: 0, sessions: [] }),
  );
});

test('it answers any other op UNKNOWN_OP', async () => {
  const ctx = await setupTest();

  const path = join(ctx.directoryPath, 'v.sock');

  await startStubInnerAgent(path, { inner: { up: true, restarts: 0 }, stack: ctx.stack });

  await expect(sendAgentRequest(dialStubAgent(path), { op: 'thaw' })).rejects.toMatchObject({
    code: 'UNKNOWN_OP',
  });
});
