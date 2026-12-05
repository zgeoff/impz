import { expect, onTestFinished, test } from 'bun:test';
import { createImpClient } from '@impz/client';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { updateEnv, waitFor } from '@zgeoff/testing';
import { runWhois } from '../identity/auth/create-tailnet-identities';
import { PEER_HEADER } from '../network/proxy/forwarded-peers';
import { createImage } from '../platform/db/create-image';
import { readImpByName } from '../platform/db/list-imps';
import { loadOrCreateHostId } from '../platform/host/load-or-create-host-id';
import { buildMockNewImage } from '../test-utils/imps/build-mock-new-image';
import { buildStubTailscale } from '../test-utils/network/build-stub-tailscale';
import { buildImagePaths } from '../vm/storage/build-imp-paths';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const tailscale = buildStubTailscale();

  const harness = await startTestImpd(stack, {
    env: readImpEnv(),
    boundaries: { whois: (address) => runWhois(address, tailscale.run) },
  });

  return {
    db: harness.db,
    dataDir: harness.dataDir,
    impd: harness.impd,
    client: harness.client,
    tailscale,

    // a client whose calls the wake proxy hands over from a tailnet address, with no token
    connectFrom: (address: string) =>
      createImpClient({
        url: harness.url,
        fetch: (request: Request) => {
          const handed = new Request(request);

          handed.headers.set(PEER_HEADER, harness.impd.peers.register(address));

          return fetch(handed);
        },
      }),
  };
}

test('#imps.setPolicy refuses a builder', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'imp-build-x', image: 'base', kind: 'builder' });

  const setting = ctx.client.imps.setPolicy({
    name: 'imp-build-x',
    policy: { mode: 'open', allow: [] },
  });

  expect(setting).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'imp-build-x is an image builder that impd made for one build; only rm reaches it',
  });
});

test('#exec.ticket refuses a builder', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'imp-build-x', image: 'base', kind: 'builder' });

  const ticketing = ctx.client.exec.ticket({ name: 'imp-build-x' });

  expect(ticketing).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'imp-build-x is an image builder that impd made for one build; only rm reaches it',
  });
});

test('#imps.fork refuses a builder as its source', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'imp-build-x', image: 'base', kind: 'builder' });

  const forking = ctx.client.imps.fork({ source: 'imp-build-x', name: 'copy' });

  expect(forking).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'imp-build-x is an image builder that impd made for one build; only rm reaches it',
  });
});

test('#imps.stop refuses a builder', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'imp-build-x', image: 'base', kind: 'builder' });

  const stopping = ctx.client.imps.stop({ name: 'imp-build-x' });

  expect(stopping).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'imp-build-x is an image builder that impd made for one build; only rm reaches it',
  });
});

test('#checkpoints.create refuses a builder', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'imp-build-x', image: 'base', kind: 'builder' });

  const checkpointing = ctx.client.checkpoints.create({ name: 'imp-build-x' });

  expect(checkpointing).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'imp-build-x is an image builder that impd made for one build; only rm reaches it',
  });
});

test('#images.add refuses a template of a builder', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'imp-build-x', image: 'base', kind: 'builder' });

  const adding = ctx.client.images.add({ imp: 'imp-build-x', name: 'tpl' });

  expect(adding).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'imp-build-x is an image builder that impd made for one build; only rm reaches it',
  });
});

test('#moves.prepare refuses a builder', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'imp-build-x', image: 'base', kind: 'builder' });

  const preparing = ctx.client.moves.prepare({ name: 'imp-build-x' });

  expect(preparing).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'imp-build-x is an image builder that impd made for one build; only rm reaches it',
  });
});

test('#imps.list leaves out a builder unless the caller asks for builders', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'imp-build-x', image: 'base', kind: 'builder' });
  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const listed = await ctx.client.imps.list();

  expect(listed.map((imp) => imp.name)).toStrictEqual(['dev']);
});

test('#imps.list lists a builder when the caller asks for builders', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'imp-build-x', image: 'base', kind: 'builder' });
  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const all = await ctx.client.imps.list({ builders: true });

  expect(all.map((imp) => [imp.name, imp.kind])).toStrictEqual([
    ['dev', 'user'],
    ['imp-build-x', 'builder'],
  ]);
});

test('#imps.get shows a builder by its name as a builder', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'imp-build-x', image: 'base', kind: 'builder' });

  const info = await ctx.client.imps.get({ name: 'imp-build-x' });

  expect(info.kind).toBe('builder');
});

test('#imps.destroy removes a builder', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'imp-build-x', image: 'base', kind: 'builder' });
  await ctx.client.imps.destroy({ name: 'imp-build-x' });

  const gone = await readImpByName(ctx.db, 'imp-build-x');

  expect(gone).toBeUndefined();
});

test('#imps.destroy refuses the id of an imp that a new imp under the name replaced, and keeps the new imp', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  const first = await ctx.client.imps.create({ name: 'scratch', image: 'base' });

  await ctx.client.imps.destroy({ name: 'scratch' });

  const second = await ctx.client.imps.create({ name: 'scratch', image: 'base' });

  const failure = await ctx.client.imps.destroy({ name: 'scratch', id: first.id }).then(
    () => null,
    (error: unknown) => error,
  );

  const kept = await readImpByName(ctx.db, 'scratch');

  expect(failure).toMatchObject({
    code: 'CONFLICT',
    data: { kind: 'imp', name: 'scratch', reason: 'id_changed' },
  });

  expect(kept?.id).toBe(second.id);
});

test('#imps.destroy removes the imp whose id the call names', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  const created = await ctx.client.imps.create({ name: 'scratch', image: 'base' });

  await ctx.client.imps.destroy({ name: 'scratch', id: created.id });

  const gone = await readImpByName(ctx.db, 'scratch');

  expect(gone).toBeUndefined();
});

test('#imps.create makes the caller the owner, with no project and no labels', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.client.imps.create({ name: 'dev', image: 'base' });

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp).toMatchObject({
    owner: { iss: `host:${loadOrCreateHostId(ctx.dataDir)}`, sub: 'token:root' },
    project: null,
    labels: {},
  });
});

test('#imps.create gives the imp of a tagged node with no stable ID no owner', async () => {
  updateEnv('IMP_TAILNET_IDENTITIES', '[{"match":"tag:ci","scope":"manage"}]');

  const ctx = await setupTest();

  ctx.tailscale.registerPeer('100.101.102.103', {
    node: 'runner',
    login: null,
    tags: ['tag:ci'],
    stableId: null,
  });

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.connectFrom('100.101.102.103').imps.create({ name: 'dev', image: 'base' });

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.owner).toBeNull();
});

test('#imps.create makes a tagged node with a stable ID the owner by its node ID', async () => {
  updateEnv('IMP_TAILNET_IDENTITIES', '[{"match":"tag:ci","scope":"manage"}]');

  const ctx = await setupTest();

  ctx.tailscale.registerPeer('100.101.102.103', {
    node: 'runner',
    login: null,
    tags: ['tag:ci'],
    stableId: '42',
  });

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.connectFrom('100.101.102.103').imps.create({ name: 'dev', image: 'base' });

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.owner).toStrictEqual({
    iss: `host:${loadOrCreateHostId(ctx.dataDir)}`,
    sub: 'tailnet-node:42',
  });
});

test('#imps.fork makes the caller the owner of the fork', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.client.imps.fork({ source: 'dev', name: 'copy' });

  const imp = await readImpByName(ctx.db, 'copy');

  expect(imp).toMatchObject({
    owner: { iss: `host:${loadOrCreateHostId(ctx.dataDir)}`, sub: 'token:root' },
  });
});

test('#imps.stop records the imp’s ID in the audit log', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  const created = await ctx.client.imps.create({ name: 'dev', image: 'base' });

  await ctx.client.imps.stop({ name: 'dev' });

  const row = await waitFor(async () => {
    const found = await ctx.db
      .selectFrom('api_audit')
      .selectAll()
      .where('procedure', '=', 'imps.stop')
      .executeTakeFirst();

    expect(found).toBeDefined();

    return found;
  });

  expect(row).toMatchObject({ imp_name: 'dev', imp_id: created.id, imp_project: null });
});
