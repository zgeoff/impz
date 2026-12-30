import { expect, onTestFinished, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { createBackupS3Proxy } from './create-backup-s3-proxy';

function setupTest() {
  const forwarded: string[] = [];
  const deletion: { wait?: () => Promise<void> } = {};

  const upstream = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      forwarded.push(`${request.method} ${new URL(request.url).pathname}`);

      if (request.method === 'DELETE') {
        await deletion.wait?.();
      }

      return new Response(null, { status: 200 });
    },
  });

  onTestFinished(() => upstream.stop(true));

  const upstreamPort = upstream.url.port;
  const observed: { nowMs: number; committed: string | null } = { nowMs: 0, committed: null };

  const proxy = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: createBackupS3Proxy({
      upstreamPort: Number(upstreamPort),
      now: () => observed.nowMs,
      readCommittedSnapshotID: () => observed.committed,
    }),
  });

  onTestFinished(() => proxy.stop(true));

  return {
    forwarded,
    deletion,
    observed,
    control: (action: string) =>
      fetch(new URL(`/__backup_test__/${action}`, proxy.url), { method: 'POST' }),
    readStatus: async (): Promise<unknown> => {
      const response = await fetch(new URL('/__backup_test__/status', proxy.url), {
        method: 'POST',
      });

      return response.json();
    },
    put: (id: string) => fetch(new URL(`/imp-e2e/snapshots/${id}`, proxy.url), { method: 'PUT' }),
    remove: (id: string) =>
      fetch(new URL(`/imp-e2e/snapshots/${id}`, proxy.url), { method: 'DELETE' }),
    removeBatch: (id: string) =>
      fetch(new URL('/imp-e2e?delete', proxy.url), {
        method: 'POST',
        body: `<Delete><Object><Key>snapshots/${id}</Key></Object></Delete>`,
      }),
  };
}

test('it preserves the first refusal’s time and committed snapshot across later uploads', async () => {
  const ctx = setupTest();
  const old = 'a'.repeat(64);
  const refused = 'b'.repeat(64);
  const later = 'c'.repeat(64);

  await ctx.put(old);
  await ctx.control('deny-retention');
  await ctx.put(refused);

  ctx.observed.nowMs = 2000;
  ctx.observed.committed = refused.slice(0, 8);

  const first = await ctx.remove(old);

  await ctx.put(later);

  ctx.observed.nowMs = 3000;
  ctx.observed.committed = later;

  const second = await ctx.removeBatch(refused);
  const status = await ctx.readStatus();

  expect({
    responses: [first.status, second.status],
    status,
    forwarded: ctx.forwarded,
  }).toStrictEqual({
    responses: [403, 403],
    status: {
      isWaiting: false,
      lastUploadedSnapshotID: later,
      refusal: { snapshotID: refused, committedSnapshotID: refused, atMs: 2000 },
      retained: null,
    },
    forwarded: [
      `PUT /imp-e2e/snapshots/${old}`,
      `PUT /imp-e2e/snapshots/${refused}`,
      `PUT /imp-e2e/snapshots/${later}`,
    ],
  });
});

test('it holds the next upload until the survivor can be observed and then protects the survivor', async () => {
  const ctx = setupTest();
  const old = 'a'.repeat(64);
  const kept = 'b'.repeat(64);
  const later = 'c'.repeat(64);

  await ctx.put(old);
  await ctx.control('allow-retention-on-next-upload');

  const beforeUpload = await ctx.remove(old);

  await ctx.put(kept);

  ctx.observed.committed = kept;
  ctx.observed.nowMs = 2000;

  const afterUpload = await ctx.removeBatch(old);

  const nextUpload = ctx.put(later);

  try {
    await waitFor(
      async () => {
        const status = await ctx.readStatus();

        expect(status).toMatchObject({ isWaiting: true, lastUploadedSnapshotID: kept });
      },
      { timeoutMs: 1000 },
    );

    expect(ctx.forwarded).toStrictEqual([
      `PUT /imp-e2e/snapshots/${old}`,
      `PUT /imp-e2e/snapshots/${kept}`,
      'POST /imp-e2e',
    ]);
  } finally {
    await ctx.control('release');

    await nextUpload;
  }

  ctx.observed.committed = later;
  ctx.observed.nowMs = 3000;

  const afterNextTick = await ctx.remove(kept);
  const status = await ctx.readStatus();

  expect({
    responses: [beforeUpload.status, afterUpload.status, afterNextTick.status],
    status,
    forwarded: ctx.forwarded,
  }).toStrictEqual({
    responses: [403, 200, 403],
    status: {
      isWaiting: false,
      lastUploadedSnapshotID: later,
      refusal: null,
      retained: { snapshotID: kept, committedSnapshotID: kept, atMs: 2000 },
    },
    forwarded: [
      `PUT /imp-e2e/snapshots/${old}`,
      `PUT /imp-e2e/snapshots/${kept}`,
      'POST /imp-e2e',
      `PUT /imp-e2e/snapshots/${later}`,
    ],
  });
});

test('it captures the commit before forwarding deletion and publishes it after success', async () => {
  const ctx = setupTest();
  const committed = 'a'.repeat(64);
  const uploaded = 'b'.repeat(64);

  await ctx.put(committed);
  await ctx.control('allow-retention-on-next-upload');
  await ctx.put(uploaded);

  ctx.observed.committed = committed;
  ctx.observed.nowMs = 2000;

  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();

  ctx.deletion.wait = () => {
    started.resolve();

    return finish.promise;
  };

  const pending = ctx.remove(committed);

  try {
    await started.promise;

    ctx.observed.committed = uploaded;
    ctx.observed.nowMs = 3000;

    const status = await ctx.readStatus();

    expect(status).toMatchObject({ retained: null });
  } finally {
    finish.resolve();

    await pending;
  }

  const status = await ctx.readStatus();

  expect(status).toStrictEqual({
    isWaiting: false,
    lastUploadedSnapshotID: uploaded,
    refusal: null,
    retained: { snapshotID: uploaded, committedSnapshotID: committed, atMs: 2000 },
  });
});

test('it cannot match an ambiguous short commit ID to the snapshot being retained', async () => {
  const ctx = setupTest();
  const prefix = 'feedface';
  const old = prefix + 'a'.repeat(56);
  const uploaded = prefix + 'b'.repeat(56);

  await ctx.put(old);
  await ctx.control('allow-retention-on-next-upload');
  await ctx.put(uploaded);

  ctx.observed.committed = prefix;

  await ctx.remove(old);

  const status = await ctx.readStatus();

  expect(status).toStrictEqual({
    isWaiting: false,
    lastUploadedSnapshotID: uploaded,
    refusal: null,
    retained: { snapshotID: uploaded, committedSnapshotID: null, atMs: 0 },
  });
});
