import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FRAME_TYPES, encodeFrame } from '@impz/agent-protocol';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { readGuestReply } from './read-guest-reply';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'guest-reply-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  return { path: join(directory, 'agent.sock') };
}

test('it reads only the first reply even when the guest keeps streaming', async () => {
  const ctx = await setupTest();

  await startStubAgent(ctx.path, (socket) => {
    socket.write(encodeFrame(FRAME_TYPES.stdout, new Uint8Array([1])));
    socket.write(encodeFrame(FRAME_TYPES.stdout, new Uint8Array([2])));
  });

  const reply = await readGuestReply(ctx.path, { op: 'exec', argv: ['echo'] });

  expect(reply).toStrictEqual({ type: FRAME_TYPES.stdout, payload: new Uint8Array([1]) });
});

test('it rejects when the guest closes without a reply', async () => {
  const ctx = await setupTest();

  await startStubAgent(ctx.path, (socket) => {
    socket.end();
  });

  await expect(readGuestReply(ctx.path, { op: 'ping' })).rejects.toThrow(
    'the guest closed without a reply',
  );
});
