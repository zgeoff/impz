import { expect, onTestFinished, test } from 'bun:test';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { FilesID, Json } from '../../core/tables/types';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import { listImages, readImageByName } from '../../platform/db/create-image';
import { seedImageAlias } from '../../test-utils/platform/seed-image-alias';
import { seedImageUnnamed } from '../../test-utils/platform/seed-image-unnamed';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  const work = harness.impd.backupWork;
  const part = work.hostParts.images;

  const image = {
    filesID: 'im-saved',
    name: 'web',
    ref: 'imp/web:latest',
    digest: `sha256:${'a'.repeat(64)}`,
    source: 'oci',
    sourceImp: null,
    arch: readHostGuestArch(),
    sizeBytes: 6,
  } as const;

  const fetched: string[] = [];

  const writeFiles = (id: FilesID, folder: string): Promise<void> => {
    fetched.push(id);

    writeFileSync(join(folder, 'rootfs.ext4'), 'rootfs');
    writeFileSync(join(folder, 'config.json'), '{"Env":["A=1"]}');

    return Promise.resolve();
  };

  const parse = (value: Json) => {
    const saved = part.parse(value);

    invariant(saved);

    return saved;
  };

  return Object.assign(harness, {
    part,
    image,
    fetched,
    writeFiles,
    parse,
    read: () => work.transactions.transact((trx) => part.read(trx)),
    restore: (images: readonly Json[]) => parse([...images]).restore(writeFiles),
    readFolder: async (name: string): Promise<string> => {
      const row = await readImageByName(harness.db, name);

      invariant(row);

      const disk = await harness.storage.openPart(row.storageKey, 'disk');

      return dirname(disk);
    },
  });
}

test('it saves each name of an image as an entry of its own, and the files once', async () => {
  const ctx = await setupTest();

  await ctx.restore([ctx.image, { ...ctx.image, name: 'web-copy' }]);

  const here = await readImageByName(ctx.db, 'web');

  invariant(here);

  const saved = await ctx.read();

  expect(saved).toStrictEqual({
    value: [
      { ...ctx.image, filesID: here.id, name: 'web', sizeBytes: here.sizeBytes },
      { ...ctx.image, filesID: here.id, name: 'web-copy', sizeBytes: here.sizeBytes },
    ],
    files: [toTagged<FilesID>(here.id)],
  });
});

test('it saves an image that lost its name while an imp was made from it, under its ID', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('base');

  await ctx.imps.createImp({ name: 'dev', image: 'base', start: false });

  await seedImageUnnamed(ctx, { artifactId: image.id });

  const saved = await ctx.read();

  expect(saved).toStrictEqual({
    value: [
      {
        filesID: image.id,
        name: image.id,
        ref: image.ref,
        digest: 'sha256:base',
        source: 'oci',
        sourceImp: null,
        arch: readHostGuestArch(),
        sizeBytes: image.sizeBytes,
      },
    ],
    files: [toTagged<FilesID>(image.id)],
  });
});

test('it saves no image that lost its name and that only an imp with backup off was made from', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('base');

  await ctx.imps.createImp({ name: 'dev', image: 'base', start: false, isBackedUp: false });

  await seedImageUnnamed(ctx, { artifactId: image.id });

  const saved = await ctx.read();

  expect(saved).toStrictEqual({ value: [], files: [] });
});

test('it brings back an image with its files, under the name and the digest it had', async () => {
  const ctx = await setupTest();
  const report = await ctx.restore([ctx.image]);
  const row = await readImageByName(ctx.db, 'web');
  const folder = await ctx.readFolder('web');

  expect(report).toStrictEqual({ restored: ['web'], left: [] });

  expect(row).toMatchObject({
    ref: 'imp/web:latest',
    digest: ctx.image.digest,
    source: 'oci',
    sourceImpID: null,
  });

  expect({
    disk: readFileSync(join(folder, 'rootfs.ext4'), 'utf8'),
    config: readFileSync(join(folder, 'config.json'), 'utf8'),
  }).toStrictEqual({ disk: 'rootfs', config: '{"Env":["A=1"]}' });
});

test('it brings back an image that has no config', async () => {
  const ctx = await setupTest();

  await ctx.parse([ctx.image]).restore((_id, folder) => {
    writeFileSync(join(folder, 'rootfs.ext4'), 'rootfs');

    return Promise.resolve();
  });

  const folder = await ctx.readFolder('web');

  expect(readdirSync(folder)).not.toContain('config.json');
});

test('it brings two names of one image back as two, and writes the files once', async () => {
  const ctx = await setupTest();
  const report = await ctx.restore([ctx.image, { ...ctx.image, name: 'web-copy' }]);
  const images = await listImages(ctx.db);

  expect({ report, fetched: ctx.fetched }).toStrictEqual({
    report: { restored: ['web', 'web-copy'], left: [] },
    fetched: ['im-saved'],
  });

  expect(images.map((image) => image.name)).toStrictEqual(['web', 'web-copy']);
  expect(new Set(images.map((image) => image.id)).size).toBe(1);
});

test('it gives a known digest a second name, and writes no files', async () => {
  const ctx = await setupTest();
  const here = await ctx.createTestImage('base');
  const report = await ctx.restore([{ ...ctx.image, digest: 'sha256:base' }]);
  const named = await readImageByName(ctx.db, 'web');
  const kept = await readImageByName(ctx.db, 'base');

  expect({ report, fetched: ctx.fetched }).toStrictEqual({
    report: { restored: ['web'], left: [] },
    fetched: [],
  });

  expect([named?.id, kept?.id]).toStrictEqual([here.id, here.id]);
});

test('it changes nothing when the same images come back again', async () => {
  const ctx = await setupTest();

  await ctx.restore([ctx.image]);

  const before = await listImages(ctx.db);
  const report = await ctx.restore([ctx.image]);
  const images = await listImages(ctx.db);

  expect({ report, fetched: ctx.fetched, images }).toStrictEqual({
    report: { restored: ['web'], left: [] },
    fetched: ['im-saved'],
    images: before,
  });
});

test.each([
  { form: 'the ID of the imp it was made from', sourceImp: 'imp-9' },
  { form: 'no source when nobody recorded one', sourceImp: null },
])('it brings back a template with $form', async (row) => {
  const ctx = await setupTest();

  await ctx.restore([
    {
      ...ctx.image,
      name: 'tools',
      ref: 'imp:tools',
      digest: 'sha256:tools',
      source: 'imp',
      sourceImp: row.sourceImp,
    },
  ]);

  const image = await readImageByName(ctx.db, 'tools');

  expect(image).toStrictEqual({
    id: expect.any(String),
    name: 'tools',
    ref: 'imp:tools',
    digest: 'sha256:tools',
    receivedDigest: null,
    source: 'imp',
    arch: readHostGuestArch(),
    sourceImpID: row.sourceImp,
    sizeBytes: expect.any(Number),
    createdAt: expect.any(Date),
    isPinned: false,
    storageKey: expect.any(String),
  });
});

test('it tags the name of an image with its digest when an alias has the name', async () => {
  const ctx = await setupTest();
  const base = await ctx.createTestImage('base');

  seedImageAlias(ctx, 'web', base);

  const report = await ctx.restore([ctx.image]);

  expect(report).toStrictEqual({ restored: ['web-aaaaaaaa'], left: [] });
});

test('it leaves out an image of another architecture, and brings back the others', async () => {
  const ctx = await setupTest();

  const host = readHostGuestArch();
  const other = host === 'x86_64' ? 'arm64' : 'x86_64';

  const report = await ctx.restore([
    { ...ctx.image, filesID: 'im-other', name: 'other', digest: 'sha256:other', arch: other },
    ctx.image,
  ]);

  expect(report).toStrictEqual({
    restored: ['web'],
    left: [
      { what: 'other', why: `image other is for ${other}, and this host boots ${host} guests` },
    ],
  });
});

test('it leaves out an image whose files the backup lacks, and gives its name to nothing', async () => {
  const ctx = await setupTest();

  const report = await ctx
    .parse([ctx.image])
    .restore(() => Promise.reject(new Error('the backup holds no copy of it')));

  const images = await listImages(ctx.db);

  expect({ report, images }).toStrictEqual({
    report: { restored: [], left: [{ what: 'web', why: 'the backup holds no copy of it' }] },
    images: [],
  });
});

test('#restoreImage brings back only the image it is asked for', async () => {
  const ctx = await setupTest();

  const saved = ctx.parse([
    ctx.image,
    { ...ctx.image, filesID: 'im-other', name: 'other', digest: 'sha256:other' },
  ]);

  const left = await saved.restoreImage({ filesID: 'im-other', name: 'other' }, ctx.writeFiles);
  const images = await listImages(ctx.db);

  expect({ left, names: images.map((image) => image.name) }).toStrictEqual({
    left: [],
    names: ['other'],
  });
});

test('#restoreImage gives an image that is here no other name', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const saved = ctx.parse([{ ...ctx.image, digest: 'sha256:base' }]);

  const left = await saved.restoreImage(ctx.image, ctx.writeFiles);
  const images = await listImages(ctx.db);

  expect({ left, fetched: ctx.fetched, names: images.map((image) => image.name) }).toStrictEqual({
    left: [],
    fetched: [],
    names: ['base'],
  });
});

test('#restoreImage brings an image with two names back under the one it is asked for', async () => {
  const ctx = await setupTest();

  const saved = ctx.parse([
    { ...ctx.image, filesID: 'im-saved', name: 'alpha' },
    { ...ctx.image, filesID: 'im-saved', name: 'web' },
  ]);

  const left = await saved.restoreImage({ filesID: 'im-saved', name: 'web' }, ctx.writeFiles);
  const images = await listImages(ctx.db);

  expect({ left, names: images.map((image) => image.name) }).toStrictEqual({
    left: [],
    names: ['web'],
  });
});

test('#restoreImage gives an image that is here without a name its name back', async () => {
  const ctx = await setupTest();
  const here = await ctx.createTestImage('base');

  await ctx.imps.createImp({ name: 'dev', image: 'base', start: false });

  await seedImageUnnamed(ctx, { artifactId: here.id });

  const saved = ctx.parse([{ ...ctx.image, digest: 'sha256:base' }]);

  const left = await saved.restoreImage(ctx.image, ctx.writeFiles);
  const named = await readImageByName(ctx.db, 'web');

  expect({ left, fetched: ctx.fetched, id: named?.id }).toStrictEqual({
    left: [],
    fetched: [],
    id: here.id,
  });
});

test('#parse answers null for an entry that lacks what an image has', async () => {
  const ctx = await setupTest();

  expect(ctx.part.parse([{ name: 'web' }])).toBeNull();
});
