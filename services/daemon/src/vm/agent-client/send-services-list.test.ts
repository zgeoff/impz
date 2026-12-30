import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FRAME_TYPES,
  OKSchema,
  ServicesListSchema,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { dialStubAgent } from '../../test-utils/vm/dial-stub-agent';
import {
  openServiceLogStream,
  readServiceAttempt,
  sendServicesPrepare,
} from './send-services-list';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-service-logs-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  return { vsockPath: join(directory, 'vsock.sock') };
}

test('#openServiceLogStream names the guest and the log start when the agent never answers', async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, () => {});

  await expect(
    openServiceLogStream(
      dialStubAgent(ctx.vsockPath),
      { service: 'web', lines: 10, follow: false },
      1,
    ),
  ).rejects.toThrowWithMessage(Error, 'the agent sent no services.logs start within 1 ms');
});

test.each([
  {
    op: 'services.prepare',
    send: sendServicesPrepare,
    reply: encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true }),
  },
  {
    op: 'services.reconcile',
    send: readServiceAttempt,
    reply: encodeMessageFrame(FRAME_TYPES.response, ServicesListSchema, {
      services: [],
      imageUser: 'dev',
    }),
  },
])('it gives $op only the time left after connecting', async (example) => {
  const ctx = setupTest();
  const agentDial = dialStubAgent(ctx.vsockPath);
  let nowMs = 0;

  await startStubAgent(ctx.vsockPath, (socket) => {
    const timer = setTimeout(() => {
      socket.end(example.reply);
    }, 100);

    socket.once('close', () => {
      clearTimeout(timer);
    });
  });

  const dial = {
    connect: async (...args: Parameters<typeof agentDial.connect>) => {
      const stream = await agentDial.connect(...args);

      nowMs += 9960;

      return stream;
    },
  };

  await expect(example.send(dial, 'web', 'attempt', () => nowMs)).rejects.toThrowWithMessage(
    Error,
    `the agent sent no ${example.op} response within 40 ms`,
  );
});
