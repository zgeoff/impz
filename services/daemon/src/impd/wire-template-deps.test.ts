import { expect, onTestFinished, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createImpClient, waitForOperation } from '@impz/client';
import { createChangeSignal, createOperationRunner, readOperationsOfKind } from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { TEST_TOKEN } from '@impz/testing';
import { buildSettledClient } from '@impz/testing/stand-in/build-settled-client';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { RPCHandler } from '@orpc/server/fetch';
import { updateEnv } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { readImpByName } from '../core/rows/list-imps';
import { buildRefused } from '../core/tables/refused';
import { readHostGuestArch } from '../platform/arch/read-host-guest-arch';
import type { ImpQueries, ImpTransaction } from '../platform/db/open-database';
import { BUILDER_IMAGE } from '../services/images/constants';
import { buildMockNewImp } from '../test-utils/core/build-mock-new-imp';
import { requireAnswer } from '../test-utils/core/require-answer';
import { withNamedImp } from '../test-utils/core/with-named-imp';
import { captureImpdLogs } from '../test-utils/platform/capture-impd-logs';
import { createImp } from '../test-utils/platform/create-imp';
import { readImageLastUsed } from '../test-utils/platform/read-image-last-used';
import { runSql } from '../test-utils/platform/run-sql';
import { seedImageLastUsed } from '../test-utils/platform/seed-image-last-used';
import { buildMockNewImage } from '../test-utils/services/build-mock-new-image';
import { buildMockPrincipal } from '../test-utils/services/build-mock-principal';
import { readStoredArtifactKeys } from '../test-utils/vm/read-stored-artifact-keys';
import { runArtifactRetention } from '../test-utils/vm/run-artifact-retention';
import { buildImagePaths, buildImpPaths } from '../vm/storage/build-imp-paths';
import { createXfsBackend } from '../vm/storage/create-xfs-backend';
import { createTemplateOperation } from './create-parts';
import { createImage, readImageByName } from './images/create-image';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dataDir = await mkdtemp(join(tmpdir(), 'impd-templates-'));

  stack.defer(() => rm(dataDir, { recursive: true, force: true }));

  const events: string[] = [];
  const clones = { after: (): Promise<unknown> => Promise.resolve() };

  const cloneDisk = async (source: string, target: string) => {
    await copyFile(source, target);

    events.push(`clone ${source.slice(dataDir.length)}`);

    await clones.after();
  };

  const harness = await startTestImpd(stack, {
    dataDir,
    cloneDisk,
    env: readImpEnv(),
    createStorage: (directory: string) =>
      createXfsBackend({
        run: runCommand,
        now: Date.now,
        dataDir: directory,
        cloneFile: cloneDisk,
      }),
    boundaries: {
      freezer: {
        freeze: () => {
          events.push('freeze');

          return Promise.resolve();
        },
        thaw: () => {
          events.push('thaw');

          return Promise.resolve();
        },
      },
    },
  });

  const readMadeImage = async (name: string) => {
    const image = await readImageByName(harness.db, name);

    invariant(image);

    return image;
  };

  return Object.assign(harness, {
    events,
    clones,
    createTemplate: async (imp: string, name: string) => {
      await harness.client.templates.create({ imp, name });

      return readMadeImage(name);
    },

    // calls back each time impd checks the caller: before the work, and then in the transaction
    // that names the image
    createWatchedTemplate: async (input: TemplateInput, watch: TemplateWatch) => {
      const eventsBefore = events.length;

      const principal = buildMockPrincipal({
        revokedBy: ['grant-1'],
        ownCredential: {
          id: 'grant-1',
          readLive: async (queries) => {
            const onCheck = events.length > eventsBefore ? watch.onPublish : watch.onStart;

            await onCheck?.(queries);

            return true;
          },
        },
      });

      const handler = new RPCHandler(harness.impd.api.router);

      const client = createImpClient({
        url: 'http://impd.test',
        token: TEST_TOKEN,
        fetch: async (request) => {
          const result = await handler.handle(request, {
            prefix: '/rpc',
            context: { principal, ends: null },
          });

          invariant(result.matched);

          return result.response;
        },
      });

      await buildSettledClient(client).templates.create(input);

      return readMadeImage(input.name);
    },
  });
}

interface TemplateInput {
  readonly imp: string;
  readonly name: string;
}

type CheckHook = (queries: Pick<ImpQueries, 'selectFrom'>) => Promise<void>;

interface TemplateWatch {
  readonly onStart?: CheckHook;
  readonly onPublish?: CheckHook;
}

test('it freezes a running imp around the clone of its disk', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  const dev = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const before = ctx.events.length;

  await ctx.createTemplate('dev', 'tools');

  expect(ctx.events.slice(before)).toStrictEqual([
    'freeze',
    `clone /imps/${dev.id}/disk.ext4`,
    'thaw',
  ]);
});

test('it adds a template image named for its imp', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  const dev = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  const image = await ctx.createTemplate('dev', 'tools');

  expect(image).toMatchObject({
    name: 'tools',
    ref: 'imp:dev',
    source: 'imp',
    arch: readHostGuestArch(),
    sourceImpID: dev.id,
    digest: expect.stringMatching(/^imp-[\da-f\-]{36}$/v),
  });
});

test('it logs the template it adds, with its imp and its time on the impd clock', async () => {
  const ctx = await setupTest();

  const lines = captureImpdLogs();
  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  ctx.clones.after = () => {
    ctx.advance(3_600_000);

    return Promise.resolve();
  };

  await ctx.createTemplate('dev', 'tools');

  expect(lines).toContainEqual(
    expect.stringMatching(/^INFO impd\.image imp=dev template tools in 36\d{5}ms$/v),
  );
});

test('it writes the imp disk as the template rootfs', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  const dev = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  await writeFile(buildImpPaths(ctx.dataDir, dev.id).disk, 'tools installed');

  const image = await ctx.createTemplate('dev', 'tools');
  const rootfs = await ctx.storage.openPart(image.storageKey, 'disk');

  await expect(readFile(rootfs, 'utf8')).resolves.toBe('tools installed');
});

test('it makes a template of a sleeping imp, and leaves the imp awake', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  const dev = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  await withNamedImp(ctx.db, 'dev', ctx.imps.sleepImp);

  const before = ctx.events.length;

  const image = await ctx.createTemplate('dev', 'woken');
  const source = await readImpByName(ctx.db, 'dev');

  expect({
    image: image.name,
    wakes: ctx.fake.wakes.length,
    state: source?.state,
    events: ctx.events.slice(before),
  }).toStrictEqual({
    image: 'woken',
    wakes: 1,
    state: 'running',
    events: ['freeze', `clone /imps/${dev.id}/disk.ext4`, 'thaw'],
  });
});

test('it clones a stopped imp without a freeze', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  const dev = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  await withNamedImp(ctx.db, 'dev', ctx.imps.stopImp);

  const before = ctx.events.length;

  await ctx.createTemplate('dev', 'cold');

  expect(ctx.events.slice(before)).toStrictEqual([`clone /imps/${dev.id}/disk.ext4`]);
});

test('it refuses a template of an imp that is still being created', async () => {
  const ctx = await setupTest();
  const base = await createImage(ctx.db, buildMockNewImage({ name: 'base' }));

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: base.name, imageArtifactId: base.id }),
  );

  const creating = ctx.createTemplate('dev', 'tools');

  await expect(creating).rejects.toMatchObject({
    code: 'INVALID_STATE',
    message: 'cannot template an imp that is creating (allowed: running, sleeping, stopped, error)',
  });
});

test('it refuses a template of an imp created with backup off, since every backup holds every image', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  await ctx.impd.imps.createImp({ name: 'chat', image: 'base', isBackedUp: false });

  const creating = ctx.createTemplate('chat', 'tools');

  await expect(creating).rejects.toMatchObject({
    code: 'NOT_BACKED_UP',
    message:
      'imp chat is left out of backups, and every backup keeps every image: make the template from an imp that is created with backups on',
  });
});

test('it refuses the builders image name for a template', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.imps.createImp({ name: 'dev', image: 'base', start: false });

  const creating = ctx.createTemplate('dev', BUILDER_IMAGE);

  await expect(creating).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: `the image name ${BUILDER_IMAGE} is impd's, for its image builders; pick another`,
  });
});

test('it gives an imp from a template the template disk', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  const dev = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  await writeFile(buildImpPaths(ctx.dataDir, dev.id).disk, 'golden');

  await ctx.createTemplate('dev', 'tools');

  const copy = await ctx.impd.imps.createImp({ name: 'copy', image: 'tools' });

  await expect(readFile(buildImpPaths(ctx.dataDir, copy.id).disk, 'utf8')).resolves.toBe('golden');
});

test('it boots an imp from a template with an identity reset', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.createTemplate('dev', 'tools');

  const before = ctx.fake.boots.length;

  await ctx.impd.imps.createImp({ name: 'copy', image: 'tools' });

  expect(ctx.fake.boots.slice(before)).toStrictEqual([{ hostname: 'copy', isIdentityReset: true }]);
});

test('it makes an imp from a template with one stored create, on its disk and with an identity reset', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const dev = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  await writeFile(buildImpPaths(ctx.dataDir, dev.id).disk, 'golden');

  await ctx.createTemplate('dev', 'tools');

  const bootsBefore = ctx.fake.boots.length;

  const started = await ctx.client.imps.startCreate({ name: 'copy', image: 'tools' });
  const ended = await waitForOperation(ctx.client, started.id);

  invariant(started.impID !== null);

  const creates = await readOperationsOfKind(ctx.db, 'imp.new');
  const disk = await readFile(buildImpPaths(ctx.dataDir, started.impID).disk, 'utf8');

  expect({
    state: ended.state,
    creates: creates.map((create) => create.targetId),
    disk,
    boots: ctx.fake.boots.slice(bootsBefore),
  }).toStrictEqual({
    state: 'succeeded',
    creates: [dev.id, started.impID],
    disk: 'golden',
    boots: [{ hostname: 'copy', isIdentityReset: true }],
  });
});

test('it clears the pending reset once the first boot reports it done', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.createTemplate('dev', 'tools');
  await ctx.impd.imps.createImp({ name: 'copy', image: 'tools' });

  const copy = await readImpByName(ctx.db, 'copy');

  expect(copy?.isIdentityResetPending).toBeFalse();
});

test('it boots a template copy without a reset after its first boot', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.createTemplate('dev', 'tools');
  await ctx.impd.imps.createImp({ name: 'copy', image: 'tools' });

  await withNamedImp(ctx.db, 'copy', ctx.imps.stopImp);

  const before = ctx.fake.boots.length;

  await withNamedImp(ctx.db, 'copy', ctx.imps.startImp);

  expect(ctx.fake.boots.slice(before)).toStrictEqual([
    { hostname: 'copy', isIdentityReset: false },
  ]);
});

test('it gives every new imp an identity', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  await ctx.impd.imps.createImp({ name: 'plain', image: 'base' });

  expect(ctx.fake.boots).toStrictEqual([{ hostname: 'plain', isIdentityReset: true }]);
});

test('it marks a template copy made stopped as owing the reset', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.createTemplate('dev', 'tools');
  await ctx.impd.imps.createImp({ name: 'copy', image: 'tools', start: false });

  const stopped = await readImpByName(ctx.db, 'copy');

  expect(stopped?.isIdentityResetPending).toBeTrue();
});

test('it resets a template copy made stopped on its first boot', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.createTemplate('dev', 'tools');
  await ctx.impd.imps.createImp({ name: 'copy', image: 'tools', start: false });

  const before = ctx.fake.boots.length;

  await withNamedImp(ctx.db, 'copy', ctx.imps.startImp);

  expect(ctx.fake.boots.slice(before)).toStrictEqual([{ hostname: 'copy', isIdentityReset: true }]);
});

test('it moves the name of a template made again to a new artifact and removes the old one once nothing holds it', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const first = await ctx.createTemplate('dev', 'tools');
  const second = await ctx.createTemplate('dev', 'tools');

  await runArtifactRetention(ctx);

  expect(second.id).not.toBe(first.id);
  expect(second.digest).not.toBe(first.digest);
  expect(existsSync(join(ctx.dataDir, 'artifacts', first.storageKey))).toBeFalse();
  expect(existsSync(join(ctx.dataDir, 'artifacts', second.storageKey))).toBeTrue();
});

test('it drops the pin of a template made again with the old files', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const first = await ctx.createTemplate('dev', 'tools');

  await ctx.impd.images.updateImagePin('tools', { isPinned: true, subject: 'owner' }, null);
  await ctx.createTemplate('dev', 'tools');

  await runArtifactRetention(ctx);

  expect(existsSync(join(ctx.dataDir, 'artifacts', first.storageKey))).toBeFalse();
});

test('it lets the files of a replaced template go, and leaves the disk of an imp made from it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const source = await ctx.imps.createImp({ name: 'birch', image: 'base', start: false });

  const disk = ctx.storage.resolveImpPaths(source.id).disk;

  await writeFile(disk, 'first disk');

  const first = await ctx.createTemplate('birch', 'tools');
  const dependent = await createReadyImp(ctx.client, { name: 'worker', image: 'tools' });

  await writeFile(disk, 'replacement disk');

  const replacement = await ctx.createTemplate('birch', 'tools');
  const firstDisk = await ctx.storage.openPart(first.storageKey, 'disk');
  const replacementDisk = await ctx.storage.openPart(replacement.storageKey, 'disk');

  await runArtifactRetention(ctx);

  expect({
    firstSurvives: existsSync(firstDisk),
    dependent: await readFile(ctx.storage.resolveImpPaths(dependent.id).disk, 'utf8'),
    replacement: await readFile(replacementDisk, 'utf8'),
  }).toStrictEqual({
    firstSurvives: false,
    dependent: 'first disk',
    replacement: 'replacement disk',
  });
});

test('it makes an old template again when an eviction runs during the clone', async () => {
  updateEnv('IMP_IMAGE_EVICT_HIGH_PERCENT', '80');
  updateEnv('IMP_IMAGE_EVICT_LOW_PERCENT', '60');

  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const first = await ctx.createTemplate('dev', 'tools');

  await seedImageLastUsed(ctx, { name: 'tools', atMs: Date.parse('2026-08-01T00:00:00Z') });

  ctx.diskUsage.usedBytes = 90 * 1024 ** 3;
  ctx.diskUsage.availableBytes = 10 * 1024 ** 3;
  ctx.clones.after = () => ctx.images.runImageEviction();

  const second = await ctx.createTemplate('dev', 'tools');
  const stored = await readImageByName(ctx.db, 'tools');

  expect(second.id).not.toBe(first.id);
  expect(stored?.digest).toBe(second.digest);
});

test('it removes an unpublished template capture after restart', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const birch = await ctx.imps.createImp({ name: 'birch', image: 'base', start: false });

  const captured = await ctx.imps.withImp({ id: birch.id, by: 'impd' }, (imp) =>
    ctx.impd.copyWork.captureDisk(imp, {
      id: 'unfinished-template',
      kind: 'template',
      holds: [{ holder: 'images:new', label: null }],
      principal: 'impd',
    }),
  );

  await ctx.restartImpd();

  const listed = await ctx.impd.files.listFiles({ kind: 'template' });
  const disk = await ctx.storage.readPartState(requireAnswer(captured).storageKey, 'disk');

  expect({ listed, disk }).toStrictEqual({ listed: [], disk: 'missing' });
});

test('it keeps an OCI image published while the template is being captured', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.imps.createImp({ name: 'birch', image: 'base', start: false });

  ctx.clones.after = () => ctx.createTestImage('tools');

  const creating = ctx.createTemplate('birch', 'tools');

  await expect(creating).rejects.toMatchObject({ code: 'CONFLICT' });

  await runArtifactRetention(ctx);

  const image = await readImageByName(ctx.db, 'tools');
  const captures = await ctx.impd.files.listFiles({ kind: 'template' });

  expect({ source: image?.source, captures }).toStrictEqual({ source: 'oci', captures: [] });
});

test('it publishes a template with the ID of its source and keeps the captured identity', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const source = await ctx.imps.createImp({
    name: 'birch',
    image: 'base',
    start: false,
    isIdentityResetPending: true,
  });

  const image = await ctx.createTemplate('birch', 'tools');
  const [saved] = await ctx.impd.files.listFiles({ kind: 'template' });

  expect(image.sourceImpID).toBe(source.id);
  expect<string | null | undefined>(saved?.origin).toBe(source.id);
  expect(saved?.wasPending).toBe(true);
});

test('it leaves the name as the only hold on the files of a template', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.imps.createImp({ name: 'birch', image: 'base', start: false });

  const image = await ctx.createTemplate('birch', 'tools');

  const holds = await ctx.db
    .selectFrom('file_holds')
    .select(['holder', 'label'])
    .where('artifact_id', '=', image.id)
    .execute();

  expect(holds).toStrictEqual([{ holder: 'images', label: 'tools' }]);
});

test('it says succeeded only once the image has its name', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const source = await ctx.imps.createImp({ name: 'birch', image: 'base', start: false });

  const duringPublish: string[] = [];

  const onPublish: CheckHook = async (queries) => {
    const operations = await queries.selectFrom('operations').select(['kind', 'state']).execute();

    duringPublish.push(
      ...operations.filter((row) => row.kind === 'template.make').map((row) => row.state),
    );
  };

  await ctx.createWatchedTemplate({ imp: 'birch', name: 'tools' }, { onPublish });

  const [ended] = await readOperationsOfKind(ctx.db, 'template.make');

  expect({ duringPublish, ended: ended?.state, target: ended?.targetId }).toStrictEqual({
    duringPublish: ['running'],
    ended: 'succeeded',
    target: source.id,
  });
});

test('it says failed, with the reason, when the image gets no name', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.imps.createImp({ name: 'birch', image: 'base', start: false });

  const creating = ctx.createTemplate('birch', 'base');

  await expect(creating).rejects.toMatchObject({ code: 'CONFLICT' });

  const [ended] = await readOperationsOfKind(ctx.db, 'template.make');

  expect({ state: ended?.state, code: ended?.error?.code }).toStrictEqual({
    state: 'failed',
    code: 'CONFLICT',
  });
});

test('it holds no turn while the image is published', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const source = await ctx.imps.createImp({ name: 'birch', image: 'base', start: false });

  const busy: Record<string, boolean> = {};

  ctx.clones.after = () => {
    busy['copy'] = ctx.imps.isImpBusy(source.id);

    return Promise.resolve();
  };

  const onPublish: CheckHook = () => {
    busy['publish'] = ctx.imps.isImpBusy(source.id);

    return Promise.resolve();
  };

  await ctx.createWatchedTemplate({ imp: 'birch', name: 'tools' }, { onPublish });

  expect(busy).toStrictEqual({ copy: true, publish: false });
});

test('it leaves no files after a cancel', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.imps.createImp({ name: 'birch', image: 'base', start: false });

  ctx.clones.after = async () => {
    const [open] = await ctx.client.operations.list();

    invariant(open?.kind === 'template.make');

    await ctx.client.operations.cancel({ id: open.id });
  };

  const creating = ctx.createTemplate('birch', 'tools');

  await expect(creating).rejects.toMatchObject({
    code: 'CANCELLED',
    message: 'The operation was cancelled, so no template was made.',
  });

  const [ended] = await readOperationsOfKind(ctx.db, 'template.make');

  expect({
    state: ended?.state,
    image: await readImageByName(ctx.db, 'tools'),
    files: await ctx.impd.files.listFiles({ kind: 'template' }),
    stored: readStoredArtifactKeys(ctx.dataDir),
  }).toStrictEqual({ state: 'cancelled', image: undefined, files: [], stored: [] });
});

test('it answers that it was cancelled when a cancel comes before the copy refuses', async () => {
  const ctx = await setupTest();

  const operation = createTemplateOperation(() => crypto.randomUUID());

  const runner = createOperationRunner<ImpTransaction>({
    pause: () => Promise.resolve(),
    ids: buildTimeSortedIds(),
    withTransaction: (run) => ctx.db.transaction().execute(run),
    definitions: [operation.definition],
    changes: createChangeSignal(),
    now: ctx.now,
    log: { warning: () => {} },
  });

  const made = await operation.run(
    { ...runner, noteStored: () => {} },
    { impID: 'i_birch', startedBy: 'owner' },
    {
      copy: async () => {
        const [open] = await readOperationsOfKind(ctx.db, 'template.make');

        invariant(open);

        await runner.cancel(open.id);

        return buildRefused('INVALID_STATE', 'cannot template an imp that is creating');
      },
      dropCopy: () => Promise.resolve(),
      publish: () => Promise.resolve('an image'),
    },
  );

  const [ended] = await readOperationsOfKind(ctx.db, 'template.make');

  expect({ made, state: ended?.state }).toStrictEqual({
    made: buildRefused('CANCELLED', 'The operation was cancelled, so no template was made.'),
    state: 'cancelled',
  });
});

test('it finishes a template whose cancel comes while the image gets its name', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.imps.createImp({ name: 'birch', image: 'base', start: false });

  const cancels: Promise<{ readonly cancelRequested: boolean }>[] = [];

  const onPublish: CheckHook = async (queries) => {
    const open = await queries
      .selectFrom('operations')
      .select('id')
      .where('kind', '=', 'template.make')
      .executeTakeFirstOrThrow();

    // the cancel waits for this transaction, so nothing here may wait for the cancel
    cancels.push(ctx.client.operations.cancel({ id: open.id }));
  };

  const image = await ctx.createWatchedTemplate({ imp: 'birch', name: 'tools' }, { onPublish });
  const answers = await Promise.all(cancels);
  const [ended] = await readOperationsOfKind(ctx.db, 'template.make');
  const named = await readImageByName(ctx.db, 'tools');

  expect({
    cancelled: answers.map((answer) => answer.cancelRequested),
    state: ended?.state,
    named: named?.id,
  }).toStrictEqual({ cancelled: [false], state: 'succeeded', named: image.id });
});

test('it names no image for a caller whose token went during the copy, and leaves no files', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.imps.createImp({ name: 'birch', image: 'base', start: false });

  const made = await ctx.client.tokens.create({ name: 'ci', scope: 'manage' });

  ctx.clones.after = () => ctx.client.tokens.remove({ name: 'ci' });

  const started = await ctx
    .buildRawClient(made.secret)
    .templates.create({ imp: 'birch', name: 'tools' });

  invariant(started.operationID !== null);

  const ending = waitForOperation(ctx.client, started.operationID);

  await expect(ending).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  expect({
    image: await readImageByName(ctx.db, 'tools'),
    files: await ctx.impd.files.listFiles({ kind: 'template' }),
    stored: readStoredArtifactKeys(ctx.dataDir),
  }).toStrictEqual({ image: undefined, files: [], stored: [] });
});

test('it refuses a caller who manages the imp and not the host, before it stores anything', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.imps.createImp({ name: 'birch', image: 'base', start: false });

  const made = await ctx.client.tokens.create({ name: 'ci', scope: 'manage', imps: ['birch'] });

  const creating = ctx
    .buildRawClient(made.secret)
    .templates.create({ imp: 'birch', name: 'tools' });

  await expect(creating).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(readOperationsOfKind(ctx.db, 'template.make')).resolves.toStrictEqual([]);
});

test('it answers with its operation before the work ends', async () => {
  const copied = Promise.withResolvers<void>();

  onTestFinished(() => {
    copied.resolve();
  });

  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.imps.createImp({ name: 'birch', image: 'base', start: false });

  ctx.clones.after = () => copied.promise;

  const started = await ctx
    .buildRawClient(TEST_TOKEN)
    .templates.create({ imp: 'birch', name: 'tools' });

  invariant(started.operationID !== null);

  copied.resolve();

  const ended = await waitForOperation(ctx.client, started.operationID);
  const image = await readImageByName(ctx.db, 'tools');

  expect({ started, ended: ended.state, image: image?.ref }).toStrictEqual({
    started: {
      operationID: expect.toBeString(),
      state: 'running',
      result: null,
      error: null,
    },
    ended: 'succeeded',
    image: 'imp:birch',
  });
});

test('it answers with the image when the work ends within the wait', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.imps.createImp({ name: 'birch', image: 'base', start: false });

  const answer = await ctx
    .buildRawClient(TEST_TOKEN)
    .templates.create({ imp: 'birch', name: 'tools', waitSeconds: 25 });

  expect(answer).toStrictEqual({
    operationID: expect.toBeString(),
    state: 'succeeded',
    result: {
      id: expect.toBeString(),
      name: 'tools',
      ref: 'imp:birch',
      digest: expect.toBeString(),
      source: 'imp',
      createdAt: expect.toBeValidDate(),
      sizeBytes: expect.toBeNumber(),
      arch: readHostGuestArch(),
      pinned: false,
      aliases: [],
    },
    error: null,
  });
});

test('it shows the aliases of a template it makes again', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.imps.createImp({ name: 'birch', image: 'base', start: false });
  await ctx.createTemplate('birch', 'tools');
  await ctx.client.images.alias({ alias: 'agent', image: 'tools' });

  const image = await ctx.client.templates.create({ imp: 'birch', name: 'tools' });

  expect(image.aliases).toStrictEqual(['agent']);
});

test('it refuses a template the name of an alias', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.imps.createImp({ name: 'birch', image: 'base', start: false });
  await ctx.client.images.alias({ alias: 'agent', image: 'base' });

  const creating = ctx.createTemplate('birch', 'agent');

  await expect(creating).rejects.toMatchObject({ code: 'CONFLICT' });
});

test('it records impd clock as the last use of a template it makes', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  ctx.advance(4 * 365 * 24 * 60 * 60 * 1000);

  await ctx.createTemplate('dev', 'tools');

  const lastUsedAt = await readImageLastUsed(ctx.db, 'tools');

  expect(lastUsedAt?.getTime()).toBeWithin(ctx.now() - 60_000, ctx.now() + 1);
});

test('it evicts an old unused image after it makes a template while storage is full', async () => {
  updateEnv('IMP_IMAGE_EVICT_HIGH_PERCENT', '80');
  updateEnv('IMP_IMAGE_EVICT_LOW_PERCENT', '60');

  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });
  const oldImage = buildMockNewImage({ name: 'web-2222222', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');
  await Bun.write(buildImagePaths(ctx.dataDir, oldImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);
  await createImage(ctx.db, oldImage);

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  await seedImageLastUsed(ctx, { name: 'web-2222222', atMs: Date.parse('2026-08-01T00:00:00Z') });

  ctx.diskUsage.usedBytes = 90 * 1024 ** 3;
  ctx.diskUsage.availableBytes = 10 * 1024 ** 3;

  await ctx.createTemplate('dev', 'tools');

  const old = await readImageByName(ctx.db, 'web-2222222');

  expect(old).toBeUndefined();
});

test('it gives imps made after a template is made again its new disk, and older imps keep theirs', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  const dev = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  await writeFile(buildImpPaths(ctx.dataDir, dev.id).disk, 'v1');

  await ctx.createTemplate('dev', 'tools');

  const old = await ctx.impd.imps.createImp({ name: 'old', image: 'tools' });

  await writeFile(buildImpPaths(ctx.dataDir, dev.id).disk, 'v2');

  await ctx.createTemplate('dev', 'tools');

  const made = await ctx.impd.imps.createImp({ name: 'new', image: 'tools' });
  const oldDisk = await readFile(buildImpPaths(ctx.dataDir, old.id).disk, 'utf8');
  const newDisk = await readFile(buildImpPaths(ctx.dataDir, made.id).disk, 'utf8');

  expect(oldDisk).toBe('v1');
  expect(newDisk).toBe('v2');
});

test('it refuses a name that an image has, before it freezes the guest', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const before = ctx.events.length;
  const creating = ctx.createTemplate('dev', 'base');

  await expect(creating).rejects.toMatchObject({
    code: 'CONFLICT',
    message: 'image base is a docker image; give the template a name of its own',
  });

  expect(ctx.events.slice(before)).toStrictEqual([]);
});

test('it refuses a docker image add over the name of a template', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.createTemplate('dev', 'tools');

  const adding = ctx.impd.images.addImage('ubuntu:24.04', 'tools');

  await expect(adding).resolves.toMatchObject({
    kind: 'refused',
    code: 'CONFLICT',
    message: 'image tools is a template; make it again from an imp, or pick another name',
  });
});

test('it refuses an imp disk smaller than its template disk', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base', diskMib: 64 });
  await ctx.createTemplate('dev', 'tools');

  const creating = ctx.impd.imps.createImp({ name: 'small', image: 'tools', diskMib: 32 });

  await expect(creating).rejects.toMatchObject({
    message: "a disk of 32.0 MiB is smaller than template tools's disk (64.0 MiB)",
  });
});

test('it gives an imp from a template at least the template disk size', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base', diskMib: 64 });
  await ctx.createTemplate('dev', 'tools');

  const sized = await ctx.impd.imps.createImp({ name: 'sized', image: 'tools' });

  expect(sized.diskMib).toBe(64);
});

test('it refuses to remove a template an imp uses', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.createTemplate('dev', 'tools');
  await ctx.impd.imps.createImp({ name: 'copy', image: 'tools' });

  const removing = ctx.impd.images.removeImage('tools');

  await expect(removing).resolves.toMatchObject({
    kind: 'refused',
    code: 'CONFLICT',
    message: 'image tools is used by 1 imp(s)',
  });
});

test('it removes a template no imp uses, and its disk', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const image = await ctx.createTemplate('dev', 'tools');

  await ctx.impd.images.removeImage('tools');

  await runArtifactRetention(ctx);

  expect(existsSync(join(ctx.dataDir, 'artifacts', image.storageKey))).toBeFalse();
});

test('it keeps the reset pending when the boot reports it failed', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.createTemplate('dev', 'tools');

  ctx.fake.setIdentityReset('failed');

  const lines = captureImpdLogs();

  await ctx.impd.imps.createImp({ name: 'copy', image: 'tools' });

  const copy = await readImpByName(ctx.db, 'copy');

  expect(copy?.isIdentityResetPending).toBeTrue();

  expect(lines).toContain(
    'INFO impd.imps imp=copy the identity reset did not finish (failed); the next boot tries again',
  );
});

test('it keeps the reset pending when a boot reports nothing of it', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.createTemplate('dev', 'tools');

  ctx.fake.setIdentityReset('failed');

  await ctx.impd.imps.createImp({ name: 'copy', image: 'tools' });

  await withNamedImp(ctx.db, 'copy', ctx.imps.stopImp);

  ctx.fake.setIdentityReset(undefined);

  const lines = captureImpdLogs();

  await withNamedImp(ctx.db, 'copy', ctx.imps.startImp);

  const copy = await readImpByName(ctx.db, 'copy');

  expect(copy?.isIdentityResetPending).toBeTrue();

  expect(lines).toContain(
    'INFO impd.imps imp=copy the identity reset did not finish (no report); the next boot tries again',
  );
});

test('it clears a pending reset once a later boot reports it done', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.createTemplate('dev', 'tools');

  ctx.fake.setIdentityReset('failed');

  await ctx.impd.imps.createImp({ name: 'copy', image: 'tools' });

  await withNamedImp(ctx.db, 'copy', ctx.imps.stopImp);

  ctx.fake.setIdentityReset('ok');

  await withNamedImp(ctx.db, 'copy', ctx.imps.startImp);

  const copy = await readImpByName(ctx.db, 'copy');

  expect(copy?.isIdentityResetPending).toBeFalse();
});

test('it thaws an imp whose clone fails while it is frozen', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  const dev = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  await rm(buildImpPaths(ctx.dataDir, dev.id).disk);

  const before = ctx.events.length;
  const creating = ctx.createTemplate('dev', 'tools');

  await expect(creating).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });

  expect(ctx.events.slice(before)).toStrictEqual(['freeze', 'thaw']);
});

test('it leaves no template image when the clone fails', async () => {
  const ctx = await setupTest();

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  const dev = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  await rm(buildImpPaths(ctx.dataDir, dev.id).disk);

  const creating = ctx.createTemplate('dev', 'tools');

  await creating.catch(() => {});

  const tools = await readImageByName(ctx.db, 'tools');

  await expect(creating).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });

  expect(tools).toBeUndefined();
  expect(readStoredArtifactKeys(ctx.dataDir)).toStrictEqual([]);
});

test('it refuses a template whose clone fills the disk, thaws the imp and leaves no files', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  ctx.clones.after = () =>
    Promise.reject(Object.assign(new Error('the disk is full'), { code: 'ENOSPC' }));

  const creating = ctx.createTemplate('dev', 'tools');

  await expect(creating).rejects.toMatchObject({
    code: 'DISK_FULL',
    message: expect.stringMatching(/^Not enough disk room to save /v),
  });

  const tools = await readImageByName(ctx.db, 'tools');

  expect(tools).toBeUndefined();
  expect(ctx.events.at(-1)).toBe('thaw');
  expect(readStoredArtifactKeys(ctx.dataDir)).toStrictEqual([]);
});

test('it removes the cloned disk and fails when the image row fails to write', async () => {
  const ctx = await setupTest();

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  await runSql(
    ctx.db,
    `CREATE TRIGGER refuse_templates BEFORE INSERT ON artifacts WHEN NEW.kind = 'template'
    BEGIN SELECT RAISE(ABORT, 'template rows refused'); END`,
  );

  const creating = ctx.createTemplate('dev', 'tools');

  await expect(creating).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });

  expect(readStoredArtifactKeys(ctx.dataDir)).toStrictEqual([]);
});

test('it refuses a template of an imp read before its name moved to another imp, and copies neither', async () => {
  const ctx = await setupTest();

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const moved = { events: 0 };

  const onStart: CheckHook = async () => {
    await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

    await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

    moved.events = ctx.events.length;
  };

  const creating = ctx.createWatchedTemplate({ imp: 'dev', name: 'tools' }, { onStart });

  await expect(creating).rejects.toMatchObject({ code: 'NOT_FOUND' });

  expect(moved.events).toBePositive();
  expect(ctx.events.slice(moved.events)).toStrictEqual([]);
});
