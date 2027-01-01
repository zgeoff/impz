import { expect, test } from 'bun:test';
import { ErrorResponseSchema, FRAME_TYPES, encodeMessageFrame } from '@impz/agent-protocol';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { createTempDir } from '@zgeoff/testing/fs';
import { dialStubAgent } from '../test-utils/vm/dial-stub-agent';
import { openSessionTap } from './open-session-tap';

function setupTest() {
  const root = createTempDir('imp-session-tap-');

  return { vsockPath: `${root.path}/vsock.sock` };
}

test('it refuses a tap of a session that is gone, with what the guest knows of its last run', async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, {
        error: {
          code: 'NO_SESSION',
          message: 'no session "main"',
          data: {
            bootId: '11111111-1111-4111-8111-111111111111',
            previous: {
              executionGeneration: 'd'.repeat(32),
              end: 7,
              exit: { code: 3, signal: 0 },
            },
          },
        },
      }),
    );
  });

  const tap = await openSessionTap(dialStubAgent(ctx.vsockPath), 'main');

  expect(tap).toStrictEqual({
    kind: 'refused',
    code: 'NOT_FOUND',
    message: expect.stringContaining('no session "main"'),
    data: {
      bootID: '11111111-1111-4111-8111-111111111111',
      coldBoots: [],
      previous: { executionGeneration: 'd'.repeat(32), end: 7, exitCode: 3 },
    },
  });
});

test('it refuses a tap whose session the guest can’t name', async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, {
        error: { code: 'BAD_REQUEST', message: 'session is bad' },
      }),
    );
  });

  const tap = await openSessionTap(dialStubAgent(ctx.vsockPath), 'main');

  expect(tap).toStrictEqual({
    kind: 'refused',
    code: 'NOT_FOUND',
    message: expect.stringContaining('session is bad'),
    data: null,
  });
});

test('it rejects a tap that an agent from before sessions can’t open', async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, {
        error: { code: 'UNKNOWN_OP', message: 'unknown op' },
      }),
    );
  });

  await expect(openSessionTap(dialStubAgent(ctx.vsockPath), 'main')).rejects.toMatchObject({
    code: 'AGENT_OUTDATED',
  });
});
