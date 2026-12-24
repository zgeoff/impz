import { expect, onTestFinished, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createImpClient } from '@impz/client';
import { createFilesTar } from '@impz/daemon/test-utils';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { buildImpzProgram } from '../src/test-utils/build-impz-program';
import { startBuilderProvider } from '../src/test-utils/start-builder-provider';
import { startPulumiProject } from '../src/test-utils/start-pulumi-project';

const isPulumiMissing = Bun.which('pulumi') === null;

async function setupTest() {
  const started = await startBuilderProvider();

  onTestFinished(started.dispose);

  const project = await startPulumiProject('');

  onTestFinished(project.remove);

  const workDir = await mkdtemp(join(tmpdir(), 'impz-image-e2e-'));

  onTestFinished(() => rm(workDir, { recursive: true, force: true }));

  const context = join(workDir, 'app');

  await mkdir(context);
  await writeFile(join(context, 'Dockerfile'), 'FROM scratch\nCOPY hello /hello\n');
  await writeFile(join(context, 'hello'), 'hello\n');

  return {
    ...started,
    project,
    context,
    workDir,
    writeBody: (body: string) =>
      project.writeProgram(buildImpzProgram({ url: started.harness.url, token: TEST_TOKEN, body })),
    buildBody: (ref: string): string => `
const base = new impz.Image('base', { name: 'base', source: { ref: ${JSON.stringify(ref)} } }, opts);
new impz.ImageAlias('stable', { alias: 'stable', image: base.name }, opts);
new impz.Image('web', { name: 'web', source: { build: { context: ${JSON.stringify(context)} } } }, opts);
`,
    listImages: () => started.harness.client.images.list(),
  };
}

test.skipIf(isPulumiMissing)(
  'it adds an image from an OCI ref and builds one from a local folder, uploading again only when a file changes',
  async () => {
    const ctx = await setupTest();

    await ctx.writeBody(ctx.buildBody('busybox:1.37'));

    const up = await ctx.project.run(['up', '--yes', '--skip-preview']);

    await ctx.project.run(['up', '--yes', '--skip-preview']);

    const buildsAfterTwoUps = ctx.builder.builtContexts.length;

    await writeFile(join(ctx.context, 'hello'), 'changed\n');

    const edited = await ctx.project.run(['up', '--yes', '--skip-preview']);
    const images = await ctx.listImages();

    expect(up.exitCode).toBe(0);
    expect(edited.exitCode).toBe(0);
    expect(images).toIncludeAllPartialMembers([{ name: 'base' }, { name: 'web' }]);
    expect(buildsAfterTwoUps).toBe(1);
    expect(ctx.builder.builtContexts.length).toBe(2);
  },
);

test.skipIf(isPulumiMissing)(
  'it replaces the content of an image under the same name when its source changes, and keeps its alias',
  async () => {
    const ctx = await setupTest();

    await ctx.writeBody(ctx.buildBody('busybox:1.37'));
    await ctx.project.run(['up', '--yes', '--skip-preview']);
    await ctx.writeBody(ctx.buildBody('busybox:1.36'));

    const up = await ctx.project.run(['up', '--yes', '--skip-preview']);
    const images = await ctx.listImages();

    expect(up.exitCode).toBe(0);

    expect(images.find((image) => image.name === 'base')).toMatchObject({
      ref: 'busybox:1.36',
      aliases: ['stable'],
    });
  },
);

test.skipIf(isPulumiMissing)(
  'it keeps the imp that was made from an image when the source of the image changes',
  async () => {
    const ctx = await setupTest();

    await ctx.writeBody(ctx.buildBody('busybox:1.37'));
    await ctx.project.run(['up', '--yes', '--skip-preview']);

    const created = await createReadyImp(ctx.harness.client, { name: 'worker', image: 'base' });

    await ctx.writeBody(ctx.buildBody('busybox:1.36'));

    const up = await ctx.project.run(['up', '--yes', '--skip-preview']);
    const worker = await ctx.harness.client.imps.get({ name: 'worker' });
    const images = await ctx.listImages();

    expect(up.exitCode).toBe(0);
    expect(worker.id).toBe(created.id);
    expect(worker.image).toBe('base');
    expect(images.find((image) => image.name === 'base')?.ref).toBe('busybox:1.36');
  },
);

test.skipIf(isPulumiMissing)(
  'it shows an image that was deleted outside pulumi on refresh',
  async () => {
    const ctx = await setupTest();

    await ctx.writeBody(`
new impz.Image('base', { name: 'base', source: { ref: 'busybox:1.37' } }, opts);
`);

    await ctx.project.run(['up', '--yes', '--skip-preview']);
    await ctx.harness.client.images.delete({ name: 'base' });

    const refresh = await ctx.project.run(['refresh', '--yes', '--skip-preview']);
    const preview = await ctx.project.run(['preview', '--diff']);

    expect(refresh.stdout).toContain('Image');
    expect(preview.stdout).toContain('+ impz:index:Image');
  },
);

test.skipIf(isPulumiMissing)(
  'it fails the destroy of an image that an alias outside pulumi still uses, with a clear diagnostic',
  async () => {
    const ctx = await setupTest();

    await ctx.writeBody(`
new impz.Image('base', { name: 'base', source: { ref: 'busybox:1.37' } }, opts);
`);

    await ctx.project.run(['up', '--yes', '--skip-preview']);
    await ctx.harness.client.images.alias({ alias: 'stable', image: 'base' });

    const destroy = await ctx.project.run(['destroy', '--yes', '--skip-preview']);

    expect(destroy.exitCode).not.toBe(0);
    expect(destroy.stdout + destroy.stderr).toContain('an imp or an alias still uses it');
  },
);

test.skipIf(isPulumiMissing)(
  'it refuses to import an image that was built from a local folder',
  async () => {
    const ctx = await setupTest();

    const tar = createFilesTar(ctx.workDir, { Dockerfile: 'FROM scratch\n' });
    const client = createImpClient({ url: ctx.harness.url, token: TEST_TOKEN });

    await client.createImage('web', new Uint8Array(tar));

    await ctx.writeBody(`
new impz.Image('web', { name: 'web', source: { build: { context: ${JSON.stringify(ctx.context)} } } }, { ...opts, import: 'web' });
`);

    const up = await ctx.project.run(['up', '--yes', '--skip-preview']);

    expect(up.exitCode).not.toBe(0);
    expect(up.stdout + up.stderr).toContain('cannot be imported');
  },
);
