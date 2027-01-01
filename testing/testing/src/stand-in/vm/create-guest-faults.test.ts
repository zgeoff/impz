import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { decodeJsonPayload } from '@impz/agent-protocol';
import type { RequestSchema } from '@impz/agent-protocol';
import { readGuestReply } from '../../test-utils/read-guest-reply';
import { startTestGuest } from './start-test-guest';
import type { TestGuestStartOptions } from './start-test-guest';

async function setupTest(options: Readonly<TestGuestStartOptions> = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = mkdtempSync(join(tmpdir(), 'imp-guest-faults-'));

  stack.defer(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const vsockPath = join(directory, 'vsock.sock');

  const guest = await startTestGuest(vsockPath, { ...options, stack });

  const readReply = async (request: MessageInitShape<typeof RequestSchema>) => {
    const reply = await readGuestReply(vsockPath, request);

    return decodeJsonPayload(reply);
  };

  return {
    guest,
    readReply,
    addService: (name: string) => readReply({ op: 'services.add', def: { name, argv: ['serve'] } }),
    listServices: () => readReply({ op: 'services.list' }),
  };
}

test('it fails an op until the fault is repaired', async () => {
  const ctx = await setupTest();

  const repair = ctx.guest.failOp('services.list', { code: 'INTERNAL', message: 'no list' });

  const failed = await ctx.listServices();

  repair();

  const repaired = await ctx.listServices();

  expect([failed, repaired]).toStrictEqual([
    { error: { code: 'INTERNAL', message: 'no list' } },
    { services: [], image_user: 'dev' },
  ]);
});

test('it fails an op for the service that the fault names alone', async () => {
  const ctx = await setupTest();

  ctx.guest.failOp('services.add', { code: 'INTERNAL', message: 'no room' }, 'web');

  const replies = [await ctx.addService('web'), await ctx.addService('api')];

  expect(replies).toStrictEqual([
    { error: { code: 'INTERNAL', message: 'no room' } },
    { ok: true },
  ]);
});

test.each([
  { when: 'before', services: [] },
  { when: 'after', services: [expect.toContainEntry(['name', 'web'])] },
] as const)('it cuts an add $when the guest makes it', async (row) => {
  const ctx = await setupTest();

  ctx.guest.cutNextServiceChange(row.when);

  await expect(ctx.addService('web')).toReject();

  const listed = await ctx.listServices();

  expect(listed).toStrictEqual({ services: [...row.services], image_user: 'dev' });
});

test('it cuts one change alone, and no request that changes nothing', async () => {
  const ctx = await setupTest();

  ctx.guest.cutNextServiceChange('before');

  const listed = await ctx.listServices();

  await expect(ctx.addService('web')).toReject();

  const added = await ctx.addService('web');

  expect([listed, added]).toStrictEqual([{ services: [], image_user: 'dev' }, { ok: true }]);
});

test('it holds the answer as it was when the guest made it', async () => {
  const ctx = await setupTest();

  const held = ctx.guest.holdNextAnswer('services.list');
  const listing = ctx.listServices();

  const release = await held;

  await ctx.addService('web');

  release();

  await expect(listing).resolves.toStrictEqual({ services: [], image_user: 'dev' });
});

test('it refuses an op that the agent lacks', async () => {
  const ctx = await setupTest({ lacks: ['freeze'] });
  const reply = await ctx.readReply({ op: 'freeze' });

  expect(reply).toStrictEqual({ error: { code: 'UNKNOWN_OP', message: 'unknown op freeze' } });
});

test('it lists the services of the image with no definition as an agent from before the services API', async () => {
  const ctx = await setupTest({
    imageServices: [{ name: 'dockerd', state: 'running', pid: 212, restarts: 0 }],
  });

  const listed = await ctx.listServices();

  expect(listed).toStrictEqual({
    services: [{ name: 'dockerd', state: 'running', pid: 212, restarts: 0 }],
  });
});

test('it knows no other services op as an agent from before the services API', async () => {
  const ctx = await setupTest({ imageServices: [] });
  const reply = await ctx.addService('web');

  expect(reply).toStrictEqual({
    error: { code: 'UNKNOWN_OP', message: 'unknown op services.add' },
  });
});
