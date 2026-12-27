import { expect, onTestFinished, test } from 'bun:test';
import { fromJson } from '@bufbuild/protobuf';
import {
  ErrorResponseSchema,
  FRAME_TYPES,
  RequestSchema,
  decodeJsonPayload,
  decodeMessageFrame,
} from '@impz/agent-protocol';
import { readAgentFixture } from '@impz/shared/test-utils/read-agent-fixture';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { readGuestReply } from '../test-utils/read-guest-reply';
import { GUEST_OPERATIONS } from './guest-operations';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { guest: { exec: () => ({ code: 0 }) } });

  await harness.createTestImage('ubuntu');
  await harness.imps.createImp({ name: 'box' });

  const imp = await harness.client.imps.get({ name: 'box' });

  const readSocket = (): string => {
    const path = harness.fake.findVsockPath(imp.id);

    invariant(path !== null, 'a running imp has an agent socket');

    return path;
  };

  const readFixtureReply = async (op: string) => {
    const fixture = readAgentFixture(`host/requests/${op}.json`);
    const request = fromJson(RequestSchema, fixture);

    const frame = await readGuestReply(readSocket(), request);

    return decodeMessageFrame(ErrorResponseSchema, frame).error?.code ?? 'accepted';
  };

  // Each request starts alone, with no prior listener, session or service.
  const refusals: Partial<Record<(typeof GUEST_OPERATIONS)[number], string>> = {
    'agent.accept': 'NO_CONNECTION',
    claim: 'UNKNOWN_OP',
    dial: 'DIAL_FAILED',
    'services.logs': 'NO_SERVICE',
    'services.remove': 'NO_SERVICE',
    'services.restart': 'NO_SERVICE',
    'session.attach': 'NO_SESSION',
    'session.kill': 'NO_SESSION',
    'session.tap': 'NO_SESSION',
  };

  return { client: harness.client, readSocket, readFixtureReply, refusals };
}

test.each(GUEST_OPERATIONS)('it routes %s to a newly booted guest', async (op) => {
  const ctx = await setupTest();
  const reply = await ctx.readFixtureReply(op);

  expect(reply).toBe(ctx.refusals[op] ?? 'accepted');
});

test.each(GUEST_OPERATIONS)('it routes %s after sleep and wake', async (op) => {
  const ctx = await setupTest();

  await ctx.client.imps.sleep({ name: 'box' });
  await ctx.client.imps.wake({ name: 'box' });

  const reply = await ctx.readFixtureReply(op);

  expect(reply).toBe(ctx.refusals[op] ?? 'accepted');
});

test('it refuses a checkpoint when the guest is already frozen', async () => {
  const ctx = await setupTest();

  await readGuestReply(ctx.readSocket(), { op: 'freeze' });

  await expect(ctx.client.checkpoints.create({ name: 'box' })).rejects.toThrow();
});

test('it runs the outer command as root', async () => {
  const ctx = await setupTest();

  const reply = await readGuestReply(ctx.readSocket(), {
    op: 'exec.outer',
    argv: ['id'],
    user: '0',
  });

  expect(reply.type).toBe(FRAME_TYPES.started);
});

test.each([
  { session: 'shell', message: 'an outer exec takes no session' },
  { user: 'worker', message: 'an outer exec runs as root' },
])('it refuses the request because $message', async (row) => {
  const ctx = await setupTest();

  const reply = await readGuestReply(ctx.readSocket(), {
    op: 'exec.outer',
    argv: ['id'],
    session: row.session,
    user: row.user,
  });

  expect(decodeJsonPayload(reply)).toStrictEqual({
    error: { code: 'BAD_REQUEST', message: row.message },
  });
});

test('it refuses an unknown request', async () => {
  const ctx = await setupTest();
  const reply = await readGuestReply(ctx.readSocket(), { op: 'missing' });

  expect(decodeJsonPayload(reply)).toStrictEqual({
    error: { code: 'UNKNOWN_OP', message: 'the test guest has no op missing' },
  });
});
