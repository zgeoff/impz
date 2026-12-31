import { expect, onTestFinished, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import type { Caller } from '../../api/types';
import { isRefused } from '../../core/tables/refused';
import { createBuildSlots } from './build-slots';
import { createBuildRuns } from './create-build-runs';
import { createBuildUploads } from './create-build-uploads';
import type { ImageBuildDeps } from './types';

async function setupTest() {
  const uploadFolder = await mkdtemp(join(tmpdir(), 'imp-build-uploads-'));

  onTestFinished(() => rm(uploadFolder, { recursive: true, force: true }));

  const clock = createFakeClock({ startMs: Date.parse('2026-05-06T07:08:09.000Z') });
  const slots = createBuildSlots();
  const runs = createBuildRuns(clock.now);
  const room = { heldBytes: 0 };
  const warned: unknown[] = [];

  const withRoom: ImageBuildDeps['withRoom'] = async (bytes, work) => {
    room.heldBytes += bytes;

    try {
      return await work();
    } finally {
      room.heldBytes -= bytes;
    }
  };

  const uploads = createBuildUploads({
    slots,
    runs,
    withRoom,
    settings: { uploadFolder, maxContextBytes: 1024 ** 2 },
    nowMs: clock.now,
    startTimer: clock.schedule,
    log: {
      info: () => {},
      warn: (message, fields) => {
        warned.push([message, fields]);
      },
      error: () => {},
    },
  });

  const session = new AbortController();

  const owner: Caller = {
    principal: {
      id: { iss: 'host:test', sub: 'token:owner' },
      kind: 'token',
      display: 'owner',
      leaseDisplay: 'owner',
      grants: [{ scope: 'manage', on: 'all' }],
      grantable: [],
      imageRefPrefix: null,
      credentialId: 'owner',
      revokedBy: ['owner'],
      expiresAt: null,
      impId: null,
      canOwn: true,
    },
    ended: session.signal,
  };

  return { uploadFolder, clock, slots, runs, room, warned, uploads, owner, session };
}

test('it removes an upload, frees its slot and ends its run when no build takes it in time', async () => {
  const ctx = await setupTest();

  const added = await ctx.uploads.addUpload(
    new Request('http://impd.test', { method: 'POST', body: 'tar' }),
    { name: 'web' },
    ctx.owner,
  );

  invariant(!isRefused(added));

  const waiting = await readdir(ctx.uploadFolder);

  ctx.clock.advance(5 * 60_000);

  const taken = ctx.uploads.takeUpload(added.id, ctx.owner.principal);

  const left = await readdir(ctx.uploadFolder);

  const claims = [1, 2, 3, 4].map(() => ctx.slots.claim());

  expect(waiting).toStrictEqual([`${added.id}.tar`]);
  expect(left).toStrictEqual([]);
  expect(ctx.runs.list()).toStrictEqual([]);
  expect(claims.filter((claim) => isRefused(claim))).toStrictEqual([]);

  expect(taken).toStrictEqual({
    kind: 'refused',
    code: 'NOT_FOUND',
    message: `build context upload ${added.id} not found; upload the context again`,
    data: { kind: 'image', name: added.id },
  });
});

test('it lists until when an upload waits', async () => {
  const ctx = await setupTest();

  const added = await ctx.uploads.addUpload(
    new Request('http://impd.test', { method: 'POST', body: 'tar' }),
    { name: 'web' },
    ctx.owner,
  );

  expect(added).toStrictEqual({
    id: expect.toBeString(),
    expiresAt: new Date('2026-05-06T07:13:09.000Z'),
  });

  expect(ctx.runs.list()).toStrictEqual([
    {
      name: 'web',
      source: 'upload',
      startedAt: new Date('2026-05-06T07:08:09.000Z'),
      phase: 'upload',
      step: null,
      builder: null,
      expiresAt: new Date('2026-05-06T07:13:09.000Z'),
    },
  ]);
});

test('it holds the Content-Length of an upload after it answers, until the upload expires', async () => {
  const ctx = await setupTest();

  await ctx.uploads.addUpload(
    new Request('http://impd.test', {
      method: 'POST',
      headers: { 'content-length': '1024' },
      body: new Uint8Array(1024),
    }),
    { name: 'web' },
    ctx.owner,
  );

  const waiting = ctx.room.heldBytes;

  ctx.clock.advance(5 * 60_000);

  await waitFor(() => {
    expect(ctx.room.heldBytes).toBe(0);
  });

  expect(waiting).toBe(1024);
});

test('it keeps the context, room, run and slot of a taken upload past its time to live', async () => {
  const ctx = await setupTest();

  const added = await ctx.uploads.addUpload(
    new Request('http://impd.test', {
      method: 'POST',
      headers: { 'content-length': '1024' },
      body: new Uint8Array(1024),
    }),
    { name: 'web' },
    ctx.owner,
  );

  invariant(!isRefused(added));

  const upload = ctx.uploads.takeUpload(added.id, ctx.owner.principal);

  invariant(!isRefused(upload));

  ctx.clock.advance(10 * 60_000);

  const claims = [1, 2, 3, 4].map(() => ctx.slots.claim());

  expect(existsSync(upload.tarPath)).toBeTrue();
  expect(ctx.room.heldBytes).toBe(1024);
  expect(ctx.runs.list().map((run) => [run.name, run.expiresAt])).toStrictEqual([['web', null]]);
  expect(claims.map((claim) => isRefused(claim))).toStrictEqual([false, false, false, true]);
});

test('it frees the slot and ends the run of a released upload whose context it cannot remove', async () => {
  const ctx = await setupTest();

  const added = await ctx.uploads.addUpload(
    new Request('http://impd.test', { method: 'POST', body: 'tar' }),
    { name: 'web' },
    ctx.owner,
  );

  invariant(!isRefused(added));

  const upload = ctx.uploads.takeUpload(added.id, ctx.owner.principal);

  invariant(!isRefused(upload));

  await rm(upload.tarPath);
  await mkdir(upload.tarPath);
  await writeFile(join(upload.tarPath, 'stray'), 'left behind');

  upload.release();

  const claims = [1, 2, 3, 4].map(() => ctx.slots.claim());

  expect(ctx.runs.list()).toStrictEqual([]);
  expect(claims.filter((claim) => isRefused(claim))).toStrictEqual([]);

  expect(ctx.warned).toStrictEqual([
    [
      'build context {path} not removed: {error}',
      { path: upload.tarPath, error: expect.stringContaining('EISDIR') },
    ],
  ]);
});

test("it refuses another caller's upload with not found", async () => {
  const ctx = await setupTest();

  const added = await ctx.uploads.addUpload(
    new Request('http://impd.test', { method: 'POST', body: 'tar' }),
    { name: 'web' },
    ctx.owner,
  );

  invariant(!isRefused(added));

  const refused = ctx.uploads.takeUpload(added.id, {
    ...ctx.owner.principal,
    credentialId: 'stranger',
  });

  expect(refused).toStrictEqual({
    kind: 'refused',
    code: 'NOT_FOUND',
    message: `build context upload ${added.id} not found; upload the context again`,
    data: { kind: 'image', name: added.id },
  });
});

test("it keeps an upload for its owner after it refused another caller's take", async () => {
  const ctx = await setupTest();

  const added = await ctx.uploads.addUpload(
    new Request('http://impd.test', { method: 'POST', body: 'tar' }),
    { name: 'web' },
    ctx.owner,
  );

  invariant(!isRefused(added));

  ctx.uploads.takeUpload(added.id, { ...ctx.owner.principal, credentialId: 'stranger' });

  const own = ctx.uploads.takeUpload(added.id, ctx.owner.principal);

  invariant(!isRefused(own));

  expect(own.query).toStrictEqual({ name: 'web' });
});

test('it refuses a fifth upload before it reads the body, and says when to try again', async () => {
  const ctx = await setupTest();

  for (const index of [1, 2, 3, 4]) {
    await ctx.uploads.addUpload(
      new Request('http://impd.test', { method: 'POST', body: 'tar' }),
      { name: `web${String(index)}` },
      ctx.owner,
    );
  }

  const fifth = new Request('http://impd.test', { method: 'POST', body: 'tar' });

  const refused = await ctx.uploads.addUpload(fifth, { name: 'web5' }, ctx.owner);

  expect(fifth.bodyUsed).toBeFalse();

  expect(refused).toStrictEqual({
    kind: 'refused',
    code: 'TOO_MANY_REQUESTS',
    message: '4 image builds are already uploading or running; try again in 60 s',
    data: { retryAfterS: 60 },
  });
});

test('it refuses a context whose Content-Length is over the limit, and takes no slot for it', async () => {
  const ctx = await setupTest();

  const refused = await ctx.uploads.addUpload(
    new Request('http://impd.test', {
      method: 'POST',
      headers: { 'content-length': String(2 * 1024 ** 2) },
      body: 'x',
    }),
    { name: 'web' },
    ctx.owner,
  );

  const claims = [1, 2, 3, 4].map(() => ctx.slots.claim());

  expect(claims.filter((claim) => isRefused(claim))).toStrictEqual([]);

  expect(refused).toStrictEqual({
    kind: 'refused',
    code: 'PAYLOAD_TOO_LARGE',
    message: 'the build context is larger than the limit, 1 MiB (IMP_BUILD_CONTEXT_MAX_MIB)',
  });
});

test.each([
  {
    title: 'whose bytes run over the limit',
    headers: {},
    bytes: 1024 ** 2 + 1,
    code: 'PAYLOAD_TOO_LARGE',
    message: 'the build context is larger than the limit, 1 MiB (IMP_BUILD_CONTEXT_MAX_MIB)',
  },
  {
    title: 'longer than its Content-Length',
    headers: { 'content-length': '4' },
    bytes: 64,
    code: 'BAD_REQUEST',
    message: 'the body is longer than its Content-Length',
  },
  {
    title: 'that is empty',
    headers: {},
    bytes: 0,
    code: 'BAD_REQUEST',
    message: 'the build context is empty: send a tar',
  },
])('it refuses a body $title, and keeps nothing of it', async (row) => {
  const ctx = await setupTest();

  const context = new Blob([new Uint8Array(row.bytes)]);

  const refused = await ctx.uploads.addUpload(
    new Request('http://impd.test', {
      method: 'POST',
      headers: row.headers,
      body: context.stream(),
    }),
    { name: 'web' },
    ctx.owner,
  );

  const left = await readdir(ctx.uploadFolder);

  expect(refused).toStrictEqual({ kind: 'refused', code: row.code, message: row.message });
  expect(left).toStrictEqual([]);
  expect(ctx.runs.list()).toStrictEqual([]);
});

test('it refuses an upload with no body', async () => {
  const ctx = await setupTest();

  const refused = await ctx.uploads.addUpload(
    new Request('http://impd.test', { method: 'POST' }),
    { name: 'web' },
    ctx.owner,
  );

  expect(refused).toStrictEqual({
    kind: 'refused',
    code: 'BAD_REQUEST',
    message: 'the build context is missing: send a tar',
  });
});

test('it takes a context of exactly the limit', async () => {
  const ctx = await setupTest();

  const context = new Blob([new Uint8Array(1024 ** 2)]);

  const added = await ctx.uploads.addUpload(
    new Request('http://impd.test', { method: 'POST', body: context.stream() }),
    { name: 'web' },
    ctx.owner,
  );

  expect(added).toStrictEqual({ id: expect.toBeString(), expiresAt: expect.toBeValidDate() });
});

test('it keeps nothing of an upload that the disk has no room for', async () => {
  const ctx = await setupTest();

  const uploads = createBuildUploads({
    slots: ctx.slots,
    runs: ctx.runs,
    withRoom: () =>
      Promise.resolve({ kind: 'refused', code: 'DISK_FULL', message: 'the disk is full' }),
    settings: { uploadFolder: ctx.uploadFolder, maxContextBytes: 1024 ** 2 },
    nowMs: ctx.clock.now,
    startTimer: ctx.clock.schedule,
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });

  const refused = await uploads.addUpload(
    new Request('http://impd.test', { method: 'POST', body: 'tar' }),
    { name: 'web' },
    ctx.owner,
  );

  const left = await readdir(ctx.uploadFolder);

  const claims = [1, 2, 3, 4].map(() => ctx.slots.claim());

  expect(refused).toStrictEqual({
    kind: 'refused',
    code: 'DISK_FULL',
    message: 'the disk is full',
  });

  expect(left).toStrictEqual([]);
  expect(ctx.runs.list()).toStrictEqual([]);
  expect(claims.filter((claim) => isRefused(claim))).toStrictEqual([]);
});

test('it ends an upload whose client leaves halfway, and keeps nothing of it', async () => {
  const ctx = await setupTest();

  const uploading = ctx.uploads.addUpload(
    new Request('http://impd.test', {
      method: 'POST',
      body: new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.enqueue(new Uint8Array(8));
        },
        pull: (controller) => {
          controller.error(new Error('the client left'));
        },
      }),
    }),
    { name: 'web' },
    ctx.owner,
  );

  await expect(uploading).rejects.toThrowWithMessage(Error, 'the client left');

  const left = await readdir(ctx.uploadFolder);

  const claims = [1, 2, 3, 4].map(() => ctx.slots.claim());

  expect(left).toStrictEqual([]);
  expect(ctx.room.heldBytes).toBe(0);
  expect(ctx.runs.list()).toStrictEqual([]);
  expect(claims.filter((claim) => isRefused(claim))).toStrictEqual([]);
});

test('it ends an upload whose request is aborted while the client sends nothing', async () => {
  const ctx = await setupTest();

  const client = new AbortController();

  const uploading = ctx.uploads.addUpload(
    new Request('http://impd.test', {
      method: 'POST',
      body: new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.enqueue(new Uint8Array(8));
        },
      }),
      signal: client.signal,
    }),
    { name: 'web' },
    ctx.owner,
  );

  client.abort(new Error('the client left'));

  await expect(uploading).rejects.toThrowWithMessage(Error, 'the client left');

  const left = await readdir(ctx.uploadFolder);

  expect(left).toStrictEqual([]);
  expect(ctx.room.heldBytes).toBe(0);
  expect(ctx.runs.list()).toStrictEqual([]);
});

test('it ends an upload whose credential ends while the client sends nothing, and keeps nothing of it', async () => {
  const ctx = await setupTest();

  const waiting = Promise.withResolvers<void>();

  const silent = new ReadableStream<Uint8Array>(
    {
      pull: () => {
        waiting.resolve();
      },
    },
    { highWaterMark: 0 },
  );

  const uploading = ctx.uploads.addUpload(
    new Request('http://impd.test', { method: 'POST', body: silent }),
    { name: 'web' },
    ctx.owner,
  );

  await waiting.promise;

  ctx.session.abort();

  const refused = await uploading;
  const left = await readdir(ctx.uploadFolder);

  const claims = [1, 2, 3, 4].map(() => ctx.slots.claim());

  expect(refused).toStrictEqual({
    kind: 'refused',
    code: 'UNAUTHORIZED',
    message:
      'the credential behind this upload ended or lost a permission; upload the context again, and sign in first if you logged out',
  });

  expect(left).toStrictEqual([]);
  expect(ctx.room.heldBytes).toBe(0);
  expect(ctx.runs.list()).toStrictEqual([]);
  expect(claims.filter((claim) => isRefused(claim))).toStrictEqual([]);
});

test('it names the ended credential when the disk check of its upload refuses after that', async () => {
  const ctx = await setupTest();

  const uploads = createBuildUploads({
    slots: ctx.slots,
    runs: ctx.runs,
    withRoom: () => {
      ctx.session.abort();

      return Promise.resolve({ kind: 'refused', code: 'DISK_FULL', message: 'the disk is full' });
    },
    settings: { uploadFolder: ctx.uploadFolder, maxContextBytes: 1024 ** 2 },
    nowMs: ctx.clock.now,
    startTimer: ctx.clock.schedule,
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });

  const refused = await uploads.addUpload(
    new Request('http://impd.test', { method: 'POST', body: 'tar' }),
    { name: 'web' },
    ctx.owner,
  );

  expect(refused).toMatchObject({ kind: 'refused', code: 'UNAUTHORIZED' });
});

test('it refuses an upload that is still open when it closes, and keeps nothing of it', async () => {
  const ctx = await setupTest();

  const uploading = ctx.uploads.addUpload(
    new Request('http://impd.test', {
      method: 'POST',
      body: new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.enqueue(new Uint8Array(8));
        },
      }),
    }),
    { name: 'web' },
    ctx.owner,
  );

  ctx.uploads.close();

  const refused = await uploading;
  const left = await readdir(ctx.uploadFolder);

  expect(refused).toStrictEqual({
    kind: 'refused',
    code: 'SERVICE_UNAVAILABLE',
    message: 'impd is stopping; upload the context again',
  });

  expect(left).toStrictEqual([]);
  expect(ctx.room.heldBytes).toBe(0);
  expect(ctx.runs.list()).toStrictEqual([]);
});

test('it lets go of an upload that waits when it closes, and refuses one that ends after', async () => {
  const ctx = await setupTest();

  const late = Promise.withResolvers<void>();

  await ctx.uploads.addUpload(
    new Request('http://impd.test', { method: 'POST', body: 'tar' }),
    { name: 'web' },
    ctx.owner,
  );

  const uploading = ctx.uploads.addUpload(
    new Request('http://impd.test', {
      method: 'POST',
      body: new ReadableStream<Uint8Array>({
        pull: async (controller) => {
          await late.promise;

          controller.enqueue(new Uint8Array(8));
          controller.close();
        },
      }),
    }),
    { name: 'late' },
    ctx.owner,
  );

  ctx.uploads.close();
  late.resolve();

  const refused = await uploading;
  const left = await readdir(ctx.uploadFolder);

  expect(refused).toStrictEqual({
    kind: 'refused',
    code: 'SERVICE_UNAVAILABLE',
    message: 'impd is stopping; upload the context again',
  });

  expect(left).toStrictEqual([]);
  expect(ctx.runs.list()).toStrictEqual([]);
  expect(ctx.clock.countPending()).toBe(0);
});
