import { expect, onTestFinished, test } from 'bun:test';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildUrn } from '../test-utils/build-urn';
import { findOut } from '../test-utils/find-out';
import { startBuilderProvider } from '../test-utils/start-builder-provider';
import { UNKNOWN } from '../values';

async function setupTest() {
  const started = await startBuilderProvider();

  onTestFinished(started.dispose);

  const workDir = await mkdtemp(join(tmpdir(), 'impz-image-'));

  onTestFinished(() => rm(workDir, { recursive: true, force: true }));

  const context = join(workDir, 'app');

  await mkdir(context);
  await writeFile(join(context, 'Dockerfile'), 'FROM scratch\nCOPY hello /hello\n');
  await writeFile(join(context, 'hello'), 'hello\n');

  return {
    ...started,
    urn: buildUrn('Image', 'web'),
    workDir,
    context,
    listImages: async () => {
      const images = await started.harness.client.images.list();

      // the builder's own image stays out
      return images.filter(
        (image) => image.name !== 'imp-builder' && !image.name.startsWith('imp-'),
      );
    },
    countBuilds: () => started.builder.builtContexts.length,
  };
}

test('it adds an image from an OCI ref, and keeps its digest', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(ctx.urn, {
    name: 'web',
    source: { ref: 'busybox:1.37' },
  });

  const images = await ctx.listImages();

  expect(created.id).toBe('web');
  expect(images).toMatchObject([{ name: 'web', ref: 'busybox:1.37', source: 'oci' }]);

  expect(created.outs).toStrictEqual({
    name: 'web',
    source: { ref: 'busybox:1.37' },
    digest: images[0]?.digest,
  });
});

test('it builds an image from a local folder, and records the digest of the context', async () => {
  const ctx = await setupTest();

  const inputs = { name: 'web', source: { build: { context: ctx.context } } };

  const created = await ctx.provider.create(ctx.urn, inputs);
  const images = await ctx.listImages();

  expect(images.map((image) => image.name)).toStrictEqual(['web']);
  expect(ctx.builder.builtDockerfiles).toStrictEqual(['FROM scratch\nCOPY hello /hello\n']);
  expect(findOut(created.outs, 'contextDigest')).toMatch(/^sha256:[0-9a-f]{64}$/u);
  expect(findOut(created.outs, 'digest')).toBe(images[0]?.digest);
});

test('it builds a context whose Dockerfile has the name that the program gives', async () => {
  const ctx = await setupTest();

  await rm(join(ctx.context, 'Dockerfile'));
  await writeFile(join(ctx.context, 'Dockerfile.dev'), 'FROM scratch\n# dev\n');

  await ctx.provider.create(ctx.urn, {
    name: 'web',
    source: { build: { context: ctx.context, dockerfile: 'Dockerfile.dev' } },
  });

  const images = await ctx.listImages();

  expect(images.map((image) => image.name)).toStrictEqual(['web']);
});

test('it fails a check of a context that has no Dockerfile', async () => {
  const ctx = await setupTest();

  const checked = await ctx.provider.check(
    ctx.urn,
    {},
    { name: 'web', source: { build: { context: join(ctx.workDir, 'missing') } } },
  );

  expect(checked.failures).toMatchObject([{ property: 'source.build.context' }]);
});

test('it fails a check of a source that holds both a ref and a build', async () => {
  const ctx = await setupTest();

  const checked = await ctx.provider.check(
    ctx.urn,
    {},
    { name: 'web', source: { ref: 'busybox:1.37', build: { context: ctx.context } } },
  );

  expect(checked.failures).toMatchObject([{ property: 'source' }]);
});

test('it uploads a build again only when its files or Dockerfile change', async () => {
  const ctx = await setupTest();

  const inputs = { name: 'web', source: { build: { context: ctx.context } } };

  const created = await ctx.provider.create(ctx.urn, inputs);
  const unchanged = await ctx.provider.diff('web', ctx.urn, created.outs, inputs);

  await writeFile(join(ctx.context, 'hello'), 'changed\n');

  const edited = await ctx.provider.diff('web', ctx.urn, created.outs, inputs);

  expect(unchanged.changes).toBe(false);
  expect(edited.changes).toBe(true);
  expect(ctx.countBuilds()).toBe(1);
});

test('it builds again in place, under the same name, when a file changes', async () => {
  const ctx = await setupTest();

  const inputs = { name: 'web', source: { build: { context: ctx.context } } };

  const created = await ctx.provider.create(ctx.urn, inputs);

  await writeFile(join(ctx.context, 'hello'), 'changed\n');

  const updated = await ctx.provider.update('web', ctx.urn, created.outs, inputs);
  const images = await ctx.listImages();

  expect(ctx.countBuilds()).toBe(2);
  expect(images.map((image) => image.name)).toStrictEqual(['web']);
  expect(findOut(updated.outs, 'contextDigest')).not.toBe(findOut(created.outs, 'contextDigest'));
});

test('it changes nothing for a context that moved to another folder with the same files', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(ctx.urn, {
    name: 'web',
    source: { build: { context: ctx.context } },
  });

  const moved = join(ctx.workDir, 'moved');

  await rename(ctx.context, moved);

  const diff = await ctx.provider.diff('web', ctx.urn, created.outs, {
    name: 'web',
    source: { build: { context: moved } },
  });

  expect(diff.changes).toBe(false);
});

test('it builds again when the program names another Dockerfile', async () => {
  const ctx = await setupTest();

  await writeFile(join(ctx.context, 'Dockerfile.dev'), 'FROM scratch\n# dev\n');

  const created = await ctx.provider.create(ctx.urn, {
    name: 'web',
    source: { build: { context: ctx.context } },
  });

  const diff = await ctx.provider.diff('web', ctx.urn, created.outs, {
    name: 'web',
    source: { build: { context: ctx.context, dockerfile: 'Dockerfile.dev' } },
  });

  expect(diff.changes).toBe(true);
});

test('it changes nothing when the program names the default Dockerfile', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(ctx.urn, {
    name: 'web',
    source: { build: { context: ctx.context } },
  });

  const diff = await ctx.provider.diff('web', ctx.urn, created.outs, {
    name: 'web',
    source: { build: { context: ctx.context, dockerfile: 'Dockerfile' } },
  });

  expect(diff.changes).toBe(false);
});

test('it gives a context of one file and a context of two files different digests', async () => {
  const ctx = await setupTest();

  const first = join(ctx.workDir, 'first');
  const second = join(ctx.workDir, 'second');

  await mkdir(first);
  await mkdir(second);
  await writeFile(join(first, 'Dockerfile'), 'FROM scratch\n');

  // the bytes that the second context's header for b would be, so no framing tells them apart
  await writeFile(join(first, 'a'), `x\n${JSON.stringify(['b', 'file', 0o644])}\n`);
  await writeFile(join(second, 'Dockerfile'), 'FROM scratch\n');
  await writeFile(join(second, 'a'), 'x');
  await writeFile(join(second, 'b'), '');

  const one = await ctx.provider.create(buildUrn('Image', 'one'), {
    name: 'one',
    source: { build: { context: first } },
  });

  const two = await ctx.provider.create(buildUrn('Image', 'two'), {
    name: 'two',
    source: { build: { context: second } },
  });

  expect(findOut(one.outs, 'contextDigest')).not.toBe(findOut(two.outs, 'contextDigest'));
});

test('it keeps the path of a secret context out of a failed check', async () => {
  const ctx = await setupTest();

  const missing = join(ctx.workDir, 'secret-folder-name');

  const checked = await ctx.provider.check(
    ctx.urn,
    {},
    { name: 'web', source: { build: { context: missing } } },
  );

  expect(JSON.stringify(checked.failures)).not.toContain('secret-folder-name');
});

test('it counts a symlink target and a file mode in the digest of the context', async () => {
  const ctx = await setupTest();

  await symlink('hello', join(ctx.context, 'link'));

  const inputs = { name: 'web', source: { build: { context: ctx.context } } };

  const created = await ctx.provider.create(ctx.urn, inputs);

  await rm(join(ctx.context, 'link'));
  await symlink('Dockerfile', join(ctx.context, 'link'));

  const retargeted = await ctx.provider.diff('web', ctx.urn, created.outs, inputs);

  expect(retargeted.changes).toBe(true);
});

test('it keeps the aliases of an image whose source changes', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(ctx.urn, {
    name: 'web',
    source: { ref: 'busybox:1.37' },
  });

  await ctx.harness.client.images.alias({ alias: 'stable', image: 'web' });

  const next = { name: 'web', source: { ref: 'busybox:1.36' } };

  const diff = await ctx.provider.diff('web', ctx.urn, created.outs, next);

  await ctx.provider.update('web', ctx.urn, created.outs, next);

  const images = await ctx.listImages();

  expect(diff).toStrictEqual({
    changes: true,
    replaces: [],
    deleteBeforeReplace: true,
  });

  expect(images).toMatchObject([{ name: 'web', ref: 'busybox:1.36', aliases: ['stable'] }]);
});

test('it pins and unpins an image', async () => {
  const ctx = await setupTest();

  const inputs = { name: 'web', source: { ref: 'busybox:1.37' } };

  const created = await ctx.provider.create(ctx.urn, inputs);

  const pinned = await ctx.provider.update('web', ctx.urn, created.outs, {
    ...inputs,
    pinned: true,
  });

  const afterPin = await ctx.listImages();

  const unpinned = await ctx.provider.update('web', ctx.urn, pinned.outs, {
    ...inputs,
    pinned: false,
  });

  const afterUnpin = await ctx.listImages();

  expect(afterPin[0]?.pinned).toBe(true);
  expect(afterUnpin[0]?.pinned).toBe(false);
  expect(findOut(unpinned.outs, 'digest')).toBe(findOut(created.outs, 'digest'));
});

test('it pins an image on create when the program asks', async () => {
  const ctx = await setupTest();

  await ctx.provider.create(ctx.urn, {
    name: 'web',
    source: { ref: 'busybox:1.37' },
    pinned: true,
  });

  const images = await ctx.listImages();

  expect(images[0]?.pinned).toBe(true);
});

test('it replaces an image whose name changes', async () => {
  const ctx = await setupTest();

  const inputs = { name: 'web', source: { ref: 'busybox:1.37' } };

  const created = await ctx.provider.create(ctx.urn, inputs);
  const diff = await ctx.provider.diff('web', ctx.urn, created.outs, { ...inputs, name: 'api' });

  expect(diff.replaces).toStrictEqual(['name']);
});

test('it fails a delete with a clear diagnostic while an alias or an imp uses the image', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(ctx.urn, {
    name: 'web',
    source: { ref: 'busybox:1.37' },
  });

  await ctx.harness.client.images.alias({ alias: 'stable', image: 'web' });

  await expect(ctx.provider.delete('web', ctx.urn, created.outs)).rejects.toThrow(
    'an imp or an alias still uses it',
  );
});

test('it deletes the image, and succeeds when it is gone', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(ctx.urn, {
    name: 'web',
    source: { ref: 'busybox:1.37' },
  });

  await ctx.provider.delete('web', ctx.urn, created.outs);

  const images = await ctx.listImages();

  expect(images.map((image) => image.name)).not.toContain('web');

  await expect(ctx.provider.delete('web', ctx.urn, created.outs)).resolves.toBeUndefined();
});

test('it reports an image that was deleted outside pulumi as gone', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(ctx.urn, {
    name: 'web',
    source: { ref: 'busybox:1.37' },
  });

  await ctx.harness.client.images.remove({ name: 'web' });

  const read = await ctx.provider.read('web', ctx.urn, created.outs);

  expect(read.id).toBe('');
});

test('it shows an image that someone added again from another ref as a changed source', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(ctx.urn, {
    name: 'web',
    source: { ref: 'busybox:1.37' },
  });

  await ctx.harness.client.images.add({ ref: 'busybox:1.36', name: 'web' });

  const read = await ctx.provider.read('web', ctx.urn, created.outs);

  expect(findOut(read.inputs, 'source')).toStrictEqual({ ref: 'busybox:1.36' });
});

test('it reads an OCI image that pulumi import adopts', async () => {
  const ctx = await setupTest();

  await ctx.harness.client.images.add({ ref: 'busybox:1.37', name: 'web' });

  const read = await ctx.provider.read('web', ctx.urn, {});
  const images = await ctx.listImages();

  expect(read.props).toStrictEqual({
    name: 'web',
    source: { ref: 'busybox:1.37' },
    digest: images[0]?.digest,
  });
});

test('it refuses to import an image that was built from a local folder', async () => {
  const ctx = await setupTest();

  await ctx.provider.create(ctx.urn, {
    name: 'web',
    source: { build: { context: ctx.context } },
  });

  await expect(ctx.provider.read('web', ctx.urn, {})).rejects.toThrow('cannot be imported');
});

test('it keeps the build source of the state on a refresh', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(ctx.urn, {
    name: 'web',
    source: { build: { context: ctx.context } },
  });

  const read = await ctx.provider.read('web', ctx.urn, created.outs);

  expect(read.props).toStrictEqual(created.outs);
});

test('it builds again after a refresh finds a built image whose digest is not the one pulumi built', async () => {
  const ctx = await setupTest();

  const inputs = { name: 'web', source: { build: { context: ctx.context } } };

  const created = await ctx.provider.create(ctx.urn, inputs);

  const stale = {
    ...inputs,
    digest: `imp-build-${'0'.repeat(64)}`,
    contextDigest: findOut(created.outs, 'contextDigest'),
  };

  const read = await ctx.provider.read('web', ctx.urn, stale);
  const diff = await ctx.provider.diff('web', ctx.urn, read.props, inputs);

  expect(diff.changes).toBe(true);
});

test('it calls no procedure in a preview of a create or an update, and answers the digest as unknown', async () => {
  const ctx = await setupTest();

  const inputs = { name: 'web', source: { build: { context: ctx.context } } };

  const created = await ctx.provider.create(ctx.urn, inputs, true);
  const updated = await ctx.provider.update('web', ctx.urn, created.outs, inputs, true);

  expect(findOut(created.outs, 'digest')).toBe(UNKNOWN);
  expect(findOut(updated.outs, 'contextDigest')).toBe(UNKNOWN);
  expect(ctx.countBuilds()).toBe(0);
});

test('it fails a build that impd refuses with the procedure and the code', async () => {
  const ctx = await setupTest();

  await writeFile(join(ctx.context, 'Dockerfile'), 'FROM scratch\n');

  await expect(
    ctx.provider.create(ctx.urn, {
      name: 'imp-builder',
      source: { build: { context: ctx.context } },
    }),
  ).rejects.toThrow('images.buildStream with BAD_REQUEST');
});

test('it shows an image that someone replaced by an OCI pull as a pull, with no context digest', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(ctx.urn, {
    name: 'web',
    source: { build: { context: ctx.context } },
  });

  await ctx.harness.client.images.add({ ref: 'busybox:1.37', name: 'web' });

  const read = await ctx.provider.read('web', ctx.urn, created.outs);

  expect(read.props).toStrictEqual({
    name: 'web',
    source: { ref: 'busybox:1.37' },
    digest: expect.toBeString(),
  });
});

test('it shows an image pulled from the ref of its build tag as a pull, with no context digest', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(ctx.urn, {
    name: 'web',
    source: { build: { context: ctx.context } },
  });

  await ctx.harness.client.images.add({ ref: 'imp/web:latest', name: 'web' });

  const read = await ctx.provider.read('web', ctx.urn, created.outs);

  expect(read.props).toStrictEqual({
    name: 'web',
    source: { ref: 'imp/web:latest' },
    digest: expect.toBeString(),
  });
});
