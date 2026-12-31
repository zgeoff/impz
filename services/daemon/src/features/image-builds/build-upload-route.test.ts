import { expect, test } from 'bun:test';
import { BUILD_CONTEXT_PATH } from '@impz/api';
import type { Caller } from '../../api/types';
import { buildRefused } from '../../core/tables/refused';
import { buildUploadRoute } from './build-upload-route';
import type { BuildUploads } from './create-build-uploads';
import type { ImageBuildDeps } from './types';

function setupTest() {
  const recorded: unknown[] = [];
  const logged: unknown[] = [];

  const deps = {
    checkHost: () => Promise.resolve(null),
    formatRefusal: (refused) => Response.json(refused, { status: 400 }),
    recordBuild: (build, failure) => {
      recorded.push([build.startedAtMs, build.imageName, failure]);
    },
    nowMs: () => 1000,
    log: {
      info: () => {},
      warn: () => {},
      error: (message, fields) => {
        logged.push([message, fields]);
      },
    },
  } satisfies Partial<ImageBuildDeps>;

  const caller: Caller = {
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
    ended: new AbortController().signal,
  };

  const added: unknown[] = [];

  const uploads: Pick<BuildUploads, 'addUpload'> = {
    addUpload: (_request, query) => {
      added.push(query);

      return Promise.resolve({ id: 'u1', expiresAt: new Date(5000) });
    },
  };

  return { deps, uploads, added, caller, recorded, logged };
}

test('it answers 201 with the ID of the upload and until when it waits', async () => {
  const ctx = setupTest();
  const route = buildUploadRoute(ctx.deps, ctx.uploads);

  const response = await route.handle(
    new Request(`http://impd.test${BUILD_CONTEXT_PATH}?name=web&dockerfile=sub/Dockerfile`, {
      method: 'POST',
      body: 'tar',
    }),
    ctx.caller,
  );

  const body: unknown = await response.json();

  expect([response.status, body]).toStrictEqual([
    201,
    { id: 'u1', expiresAt: '1970-01-01T00:00:05.000Z' },
  ]);

  expect(ctx.added).toStrictEqual([{ name: 'web', dockerfile: 'sub/Dockerfile' }]);
  expect(ctx.recorded).toStrictEqual([]);
});

test('it reads no body for a caller who may not manage the host, and records the refusal', async () => {
  const ctx = setupTest();
  const refused = buildRefused('FORBIDDEN', 'an image build needs manage on the host');

  const route = buildUploadRoute(
    { ...ctx.deps, checkHost: () => Promise.resolve(refused) },
    ctx.uploads,
  );

  const request = new Request(`http://impd.test${BUILD_CONTEXT_PATH}?name=web`, {
    method: 'POST',
    body: 'tar',
  });

  const response = await route.handle(request, ctx.caller);

  expect(response.status).toBe(400);
  expect(request.bodyUsed).toBeFalse();
  expect(ctx.added).toStrictEqual([]);
  expect(ctx.recorded).toStrictEqual([[1000, null, refused]]);
});

test('it refuses a query that names no image with BAD_REQUEST', async () => {
  const ctx = setupTest();
  const route = buildUploadRoute(ctx.deps, ctx.uploads);

  const response = await route.handle(
    new Request(`http://impd.test${BUILD_CONTEXT_PATH}`, { method: 'POST', body: 'tar' }),
    ctx.caller,
  );

  const body: unknown = await response.json();

  expect(body).toMatchObject({ code: 'BAD_REQUEST' });
  expect(ctx.added).toStrictEqual([]);
});

test('it answers a request that is no POST with 405', async () => {
  const ctx = setupTest();
  const route = buildUploadRoute(ctx.deps, ctx.uploads);

  const response = await route.handle(
    new Request(`http://impd.test${BUILD_CONTEXT_PATH}?name=web`),
    ctx.caller,
  );

  expect([response.status, response.headers.get('allow')]).toStrictEqual([405, 'POST']);
});

test('it logs an upload it cannot store as an error, and answers it as an internal error', async () => {
  const ctx = setupTest();

  const failure = new Error('EIO: the disk is gone');

  const route = buildUploadRoute(ctx.deps, { addUpload: () => Promise.reject(failure) });

  const response = await route.handle(
    new Request(`http://impd.test${BUILD_CONTEXT_PATH}?name=web`, { method: 'POST', body: 'tar' }),
    ctx.caller,
  );

  const body: unknown = await response.json();

  expect(body).toStrictEqual({
    kind: 'refused',
    code: 'INTERNAL_SERVER_ERROR',
    message: 'EIO: the disk is gone',
  });

  expect(ctx.logged).toStrictEqual([
    ['build context upload failed: {error}', { error: 'EIO: the disk is gone' }],
  ]);

  expect(ctx.recorded).toStrictEqual([[1000, null, failure]]);
});
