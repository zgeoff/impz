import { expect, onTestFinished, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { faker } from '@faker-js/faker';
import {
  buildImagePaths,
  buildImageStorage,
  buildMockNewImage,
  buildStubImageBuilder,
  createFilesTar,
  createImage,
  readImageByName,
  startBuilderImpd,
  startStubImpdRelease,
  updateImagePin,
} from '@impz/daemon/test-utils';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'cli-image-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  return {
    stack,
    directoryPath: directory,
    dataDir: join(directory, 'data'),
    rootToken: faker.string.alphanumeric(32),
  };
}

test('#imagesCommand prints progress lines and the step output of a build whose stderr is no terminal', async () => {
  const ctx = await setupTest();

  await mkdir(join(ctx.directoryPath, 'context'));
  await writeFile(join(ctx.directoryPath, 'context', 'Dockerfile'), 'FROM scratch\n');

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'hi' })],
    repoDigest: `sha256:${'e'.repeat(64)}`,
    buildLog:
      '#5 [2/3] RUN echo compiling widget && echo second line\n#5 0.112 compiling widget\n#5 0.113 second line\n#5 DONE 0.2s\n',
  });

  const harness = await startBuilderImpd(ctx.stack, builder, {
    dataDir: ctx.dataDir,
    rootToken: ctx.rootToken,
  });

  const result = await runCLIInProcess({
    args: ['images', 'build', join(ctx.directoryPath, 'context'), '--name', 'web', '--human'],
    env: { IMP_URL: harness.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result.code).toBe(0);

  expect(result.stderr.split('\n')).toIncludeAllMembers([
    expect.stringMatching(/^impz images build: uploading, 0m\d\ds$/v),
    expect.stringMatching(/^impz images build: building, 0m\d\ds$/v),
    '#5 [2/3] RUN echo compiling widget && echo second line',
    '#5 0.112 compiling widget',
    '#5 0.113 second line',
    expect.stringMatching(/^impz images build: unpacking, 0m\d\ds, \[2\/3\] RUN echo compiling/v),
  ]);

  expect(result.stdout).toStartWith('NAME');
});

test('#imagesCommand prints no progress and no step output for --quiet', async () => {
  const ctx = await setupTest();

  await mkdir(join(ctx.directoryPath, 'context'));
  await writeFile(join(ctx.directoryPath, 'context', 'Dockerfile'), 'FROM scratch\n');

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'hi' })],
    repoDigest: `sha256:${'e'.repeat(64)}`,
    buildLog: '#5 [2/3] RUN echo compiling widget\n#5 0.112 compiling widget\n#5 DONE 0.2s\n',
  });

  const harness = await startBuilderImpd(ctx.stack, builder, {
    dataDir: ctx.dataDir,
    rootToken: ctx.rootToken,
  });

  const result = await runCLIInProcess({
    args: ['images', 'build', join(ctx.directoryPath, 'context'), '--name', 'web', '-q', '--human'],
    env: { IMP_URL: harness.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result.code).toBe(0);
  expect(result.stderr).toBe('');
  expect(result.stdout).toStartWith('NAME');
});

test('#imagesCommand prints the image as JSON alone on stdout by default, and the progress on stderr', async () => {
  const ctx = await setupTest();

  await mkdir(join(ctx.directoryPath, 'context'));
  await writeFile(join(ctx.directoryPath, 'context', 'Dockerfile'), 'FROM scratch\n');

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'hi' })],
    repoDigest: `sha256:${'e'.repeat(64)}`,
    buildLog: '#5 [2/3] RUN echo compiling widget\n#5 0.112 compiling widget\n#5 DONE 0.2s\n',
  });

  const harness = await startBuilderImpd(ctx.stack, builder, {
    dataDir: ctx.dataDir,
    rootToken: ctx.rootToken,
  });

  const result = await runCLIInProcess({
    args: ['images', 'build', join(ctx.directoryPath, 'context'), '--name', 'web'],
    env: { IMP_URL: harness.url, IMP_TOKEN: ctx.rootToken },
  });

  const printed: unknown = JSON.parse(result.stdout);

  expect(result.code).toBe(0);
  expect(printed).toMatchObject({ name: 'web', ref: 'imp/web:latest', source: 'oci' });
  expect(result.stderr).toInclude('#5 0.112 compiling widget\n');
});

test('#imagesCommand lists a running build with its start, step and builder from another shell', async () => {
  const ctx = await setupTest();

  await mkdir(join(ctx.directoryPath, 'context'));
  await writeFile(join(ctx.directoryPath, 'context', 'Dockerfile'), 'FROM scratch\n');

  const hold = Promise.withResolvers<void>();

  onTestFinished(() => {
    hold.resolve();
  });

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'hi' })],
    onExport: () => hold.promise,
    repoDigest: `sha256:${'e'.repeat(64)}`,
    buildLog:
      '#5 [2/3] RUN echo compiling widget && echo second line\n#5 0.112 compiling widget\n#5 DONE 0.2s\n',
  });

  const harness = await startBuilderImpd(ctx.stack, builder, {
    dataDir: ctx.dataDir,
    rootToken: ctx.rootToken,
  });

  const before = new Date();

  const building = runCLIInProcess({
    args: ['images', 'build', join(ctx.directoryPath, 'context'), '--name', 'web', '-q', '--human'],
    env: { IMP_URL: harness.url, IMP_TOKEN: ctx.rootToken },
  });

  const listedJson = await waitFor(async () => {
    const result = await runCLIInProcess({
      args: ['images', 'builds'],
      env: { IMP_URL: harness.url, IMP_TOKEN: ctx.rootToken },
    });

    const builds = z.array(z.object({ phase: z.string() })).parse(JSON.parse(result.stdout));

    invariant(builds[0]?.phase === 'unpack');

    return result.stdout;
  });

  const listed: unknown = JSON.parse(listedJson);

  const table = await runCLIInProcess({
    args: ['images', 'builds', '--human'],
    env: { IMP_URL: harness.url, IMP_TOKEN: ctx.rootToken },
  });

  hold.resolve();

  const built = await building;

  expect(listed).toStrictEqual([
    {
      name: 'web',
      source: 'upload',
      startedAt: expect.toSatisfy(
        (startedAt: string) => Date.parse(startedAt) >= before.getTime() - 1000,
      ),
      phase: 'unpack',
      step: '[2/3] RUN echo compiling widget && echo second line',
      builder: expect.stringMatching(/^imp-build-[a-z0-9]{8}$/v),
      expiresAt: null,
    },
  ]);

  const tableLines: unknown = table.stdout.split('\n');

  expect(tableLines).toStrictEqual([
    expect.stringMatching(/^NAME +SOURCE +STARTED +ELAPSED +PHASE +UNTIL +STEP +BUILDER *$/v),
    expect.stringMatching(
      /^web +upload +\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ +\d+s +unpack +- +\[2\/3\] RUN echo compiling widget && echo second line +imp-build-[a-z0-9]{8} *$/v,
    ),
    '',
  ]);

  expect(built.code).toBe(0);
});

test('#imagesCommand measures the elapsed time of a running build on the clock it is given', async () => {
  const ctx = await setupTest();

  await mkdir(join(ctx.directoryPath, 'context'));
  await writeFile(join(ctx.directoryPath, 'context', 'Dockerfile'), 'FROM scratch\n');

  const hold = Promise.withResolvers<void>();

  onTestFinished(() => {
    hold.resolve();
  });

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'hi' })],
    onExport: () => hold.promise,
    repoDigest: `sha256:${'e'.repeat(64)}`,
    buildLog: '#5 [2/3] RUN echo compiling widget\n#5 DONE 0.2s\n',
  });

  const harness = await startBuilderImpd(ctx.stack, builder, {
    dataDir: ctx.dataDir,
    rootToken: ctx.rootToken,
  });

  const building = runCLIInProcess({
    args: ['images', 'build', join(ctx.directoryPath, 'context'), '--name', 'web', '-q', '--human'],
    env: { IMP_URL: harness.url, IMP_TOKEN: ctx.rootToken },
  });

  const startedAt = await waitFor(async () => {
    const result = await runCLIInProcess({
      args: ['images', 'builds'],
      env: { IMP_URL: harness.url, IMP_TOKEN: ctx.rootToken },
    });

    const builds = z
      .array(z.object({ phase: z.string(), startedAt: z.string() }))
      .parse(JSON.parse(result.stdout));

    invariant(builds[0]?.phase === 'unpack');

    return Date.parse(builds[0].startedAt);
  });

  const twoHours = 2 * 60 * 60 * 1000;

  const table = await runCLIInProcess({
    args: ['images', 'builds', '--human'],
    env: { IMP_URL: harness.url, IMP_TOKEN: ctx.rootToken },
    clock: createFakeClock({ startMs: startedAt + twoHours + 600_000 }),
  });

  hold.resolve();

  await building;

  expect(table.stdout.split('\n')[1]).toMatch(/ 2h 10m +unpack /v);
});

test('#imagesCommand refuses a relative path for --on-host, which names no directory on the impd host', async () => {
  const result = await runCLIInProcess({
    args: ['images', 'build', 'images/base', '--name', 'base', '--on-host', '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: --on-host takes an absolute path on the impd host, not images/base\n',
    code: 2,
  });
});

test('#imagesCommand has impd build a path on its own host for --on-host, and uploads no context', async () => {
  const ctx = await setupTest();

  await mkdir(join(ctx.directoryPath, 'context'));

  await writeFile(
    join(ctx.directoryPath, 'context', 'Dockerfile'),
    'FROM base.test/a:1\nCOPY . /\n',
  );

  await writeFile(join(ctx.directoryPath, 'context', 'menu.txt'), 'soup\n');

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'hi' })],
    repoDigest: `sha256:${'e'.repeat(64)}`,
  });

  const harness = await startBuilderImpd(ctx.stack, builder, {
    dataDir: ctx.dataDir,
    rootToken: ctx.rootToken,
  });

  const requests: string[] = [];

  const recorded = startStubImpdRelease(ctx.stack, (request) => {
    requests.push(new URL(request.url).pathname);

    return harness.impd.api.app.handle(request);
  });

  const result = await runCLIInProcess({
    args: [
      'images',
      'build',
      join(ctx.directoryPath, 'context'),
      '--name',
      'web',
      '--on-host',
      '--quiet',
      '--human',
    ],
    env: { IMP_URL: recorded.url, IMP_TOKEN: ctx.rootToken },
  });

  const received: unknown = result;

  const built = builder.builtContexts.map((context) =>
    Bun.spawnSync(['tar', '-t', '-f', '-'], { stdin: context }).stdout.toString(),
  );

  expect(received).toStrictEqual({
    stdout: expect.stringMatching(/^NAME [^\n]+\nweb +- +imp\/web:latest [^\n]+\n$/v),
    stderr: '',
    code: 0,
  });

  expect(requests).toStrictEqual(['/rpc/system/features', '/rpc/images/buildStream']);
  expect(built).toStrictEqual(['Dockerfile\nmenu.txt\n']);
});

test('#imagesCommand exits 2 with the refusal on stderr for a build FROM the host’s own registry', async () => {
  const ctx = await setupTest();

  await mkdir(join(ctx.directoryPath, 'context'));

  await writeFile(
    join(ctx.directoryPath, 'context', 'Dockerfile'),
    'FROM localhost:5000/pantry:1\n',
  );

  const builder = buildStubImageBuilder({ exported: [], repoDigest: `sha256:${'e'.repeat(64)}` });

  const harness = await startBuilderImpd(ctx.stack, builder, {
    dataDir: ctx.dataDir,
    rootToken: ctx.rootToken,
  });

  const result = await runCLIInProcess({
    args: [
      'images',
      'build',
      join(ctx.directoryPath, 'context'),
      '--name',
      'web',
      '--quiet',
      '--human',
    ],
    env: { IMP_URL: harness.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      "impz: BAD_REQUEST: FROM localhost:5000/pantry:1: registry localhost:5000 is the host's own\n",
    code: 2,
  });
});

test('#imagesCommand refuses a build context without a Dockerfile before any upload', async () => {
  const context = await mkdtemp(join(tmpdir(), 'imp-empty-context-'));

  onTestFinished(() => rm(context, { recursive: true, force: true }));

  const result = await runCLIInProcess({
    args: ['images', 'build', context, '--name', 'base', '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  const received: unknown = result;

  expect(received).toStrictEqual({
    stdout: '',
    stderr: expect.stringMatching(/^impz: there is no Dockerfile in /u),
    code: 2,
  });
});

test('#imagesCommand pins an image so that images list shows it pinned', async () => {
  const ctx = await setupTest();

  const harness = await startTestImpd(ctx.stack, {
    dataDir: ctx.dataDir,
    rootToken: ctx.rootToken,
  });

  await createImage(harness.db, buildMockNewImage({ name: 'ubuntu' }));

  const result = await runCLIInProcess({
    args: ['images', 'pin', 'ubuntu'],
    env: { IMP_URL: harness.url, IMP_TOKEN: ctx.rootToken },
  });

  const image = await readImageByName(harness.db, 'ubuntu');

  expect(result).toStrictEqual({ stdout: '{}\n', stderr: '', code: 0 });
  expect(image?.isPinned).toBeTrue();
});

test('#imagesCommand unpins a pinned image', async () => {
  const ctx = await setupTest();

  const harness = await startTestImpd(ctx.stack, {
    dataDir: ctx.dataDir,
    rootToken: ctx.rootToken,
  });

  await createImage(harness.db, buildMockNewImage({ name: 'ubuntu' }));

  await updateImagePin(buildImageStorage(harness.db), 'ubuntu', {
    isPinned: true,
    subject: 'tester',
  });

  const result = await runCLIInProcess({
    args: ['images', 'unpin', 'ubuntu'],
    env: { IMP_URL: harness.url, IMP_TOKEN: ctx.rootToken },
  });

  const image = await readImageByName(harness.db, 'ubuntu');

  expect(result).toStrictEqual({ stdout: '{}\n', stderr: '', code: 0 });
  expect(image?.isPinned).toBeFalse();
});

test('#imagesCommand aliases an image so that images list shows the alias', async () => {
  const ctx = await setupTest();

  const harness = await startTestImpd(ctx.stack, {
    dataDir: ctx.dataDir,
    rootToken: ctx.rootToken,
  });

  await createImage(harness.db, buildMockNewImage({ name: 'agent-3f9c2a1' }));

  const aliased = await runCLIInProcess({
    args: ['images', 'alias', 'agent', 'agent-3f9c2a1', '--human'],
    env: { IMP_URL: harness.url, IMP_TOKEN: ctx.rootToken },
  });

  const listed = await runCLIInProcess({
    args: ['images', 'list'],
    env: { IMP_URL: harness.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(aliased.code).toBe(0);
  expect(aliased.stdout).toStartWith('NAME');

  expect(JSON.parse(listed.stdout)).toStrictEqual([
    {
      id: expect.toBeString(),
      name: 'agent-3f9c2a1',
      ref: expect.toBeString(),
      digest: expect.toBeString(),
      source: 'oci',
      createdAt: expect.toBeString(),
      sizeBytes: expect.toBeNumber(),
      arch: expect.toBeOneOf(['x86_64', 'arm64']),
      pinned: false,
      aliases: ['agent'],
    },
  ]);
});

test('#imagesCommand prints the aliased image as one line of JSON', async () => {
  const ctx = await setupTest();

  const harness = await startTestImpd(ctx.stack, {
    dataDir: ctx.dataDir,
    rootToken: ctx.rootToken,
  });

  await createImage(harness.db, buildMockNewImage({ name: 'agent-3f9c2a1' }));

  const result = await runCLIInProcess({
    args: ['images', 'alias', 'agent', 'agent-3f9c2a1'],
    env: { IMP_URL: harness.url, IMP_TOKEN: ctx.rootToken },
  });

  const printed: unknown = JSON.parse(result.stdout);

  expect(printed).toStrictEqual({
    id: expect.toBeString(),
    name: 'agent-3f9c2a1',
    ref: expect.toBeString(),
    digest: expect.toBeString(),
    source: 'oci',
    createdAt: expect.toBeString(),
    sizeBytes: expect.toBeNumber(),
    arch: expect.toBeOneOf(['x86_64', 'arm64']),
    pinned: false,
    aliases: ['agent'],
  });
});

test('#imagesCommand lists the images as a table with --human', async () => {
  const ctx = await setupTest();

  const harness = await startTestImpd(ctx.stack, {
    dataDir: ctx.dataDir,
    rootToken: ctx.rootToken,
  });

  await createImage(harness.db, buildMockNewImage({ name: 'ubuntu' }));

  const result = await runCLIInProcess({
    args: ['images', 'list', '--human'],
    env: { IMP_URL: harness.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result.stdout).toStartWith('NAME');
});

test('#imagesCommand removes an alias', async () => {
  const ctx = await setupTest();

  const harness = await startTestImpd(ctx.stack, {
    dataDir: ctx.dataDir,
    rootToken: ctx.rootToken,
  });

  await createImage(harness.db, buildMockNewImage({ name: 'agent-3f9c2a1' }));

  await harness.client.images.alias({ alias: 'agent', image: 'agent-3f9c2a1' });

  const result = await runCLIInProcess({
    args: ['images', 'unalias', 'agent'],
    env: { IMP_URL: harness.url, IMP_TOKEN: ctx.rootToken },
  });

  const images = await harness.client.images.list();

  expect(result).toStrictEqual({ stdout: '{}\n', stderr: '', code: 0 });
  expect(images.map((image) => image.aliases)).toStrictEqual([[]]);
});

test('#templatesCommand makes a template of an imp and prints its image', async () => {
  const ctx = await setupTest();

  const harness = await startTestImpd(ctx.stack, {
    dataDir: ctx.dataDir,
    rootToken: ctx.rootToken,
  });

  await harness.createTestImage('ubuntu');

  await createReadyImp(harness.client, { name: 'dev', image: 'ubuntu' });

  const result = await runCLIInProcess({
    args: ['templates', 'create', 'dev', 'toolbox'],
    env: { IMP_URL: harness.url, IMP_TOKEN: ctx.rootToken },
  });

  const printed: unknown = JSON.parse(result.stdout);

  expect({ ...result, stdout: printed }).toStrictEqual({
    stdout: {
      id: expect.toBeString(),
      name: 'toolbox',
      ref: 'imp:dev',
      digest: expect.toBeString(),
      source: 'imp',
      createdAt: expect.toBeString(),
      sizeBytes: expect.toBeNumber(),
      arch: expect.toBeOneOf(['x86_64', 'arm64']),
      pinned: false,
      aliases: [],
    },
    stderr: '',
    code: 0,
  });
});

test('#templatesCommand prints why no template was made, and exits with 1', async () => {
  const ctx = await setupTest();

  const harness = await startTestImpd(ctx.stack, {
    dataDir: ctx.dataDir,
    rootToken: ctx.rootToken,
  });

  await harness.createTestImage('ubuntu');

  await createReadyImp(harness.client, { name: 'dev', image: 'ubuntu' });

  const result = await runCLIInProcess({
    args: ['templates', 'create', 'dev', 'ubuntu', '--human'],
    env: { IMP_URL: harness.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: CONFLICT: image ubuntu is a docker image; give the template a name of its own\n',
    code: 1,
  });
});

test('#templatesCommand refuses to remove a template that two imps boot from, and counts them', async () => {
  const ctx = await setupTest();

  const harness = await startTestImpd(ctx.stack, {
    dataDir: ctx.dataDir,
    rootToken: ctx.rootToken,
  });

  await harness.createTestImage('ubuntu');

  await createReadyImp(harness.client, { name: 'dev', image: 'ubuntu' });

  await harness.client.templates.create({ imp: 'dev', name: 'toolbox' });

  await createReadyImp(harness.client, { name: 'scratch', image: 'toolbox' });
  await createReadyImp(harness.client, { name: 'spare', image: 'toolbox' });

  const result = await runCLIInProcess({
    args: ['templates', 'remove', 'toolbox', '--human'],
    env: { IMP_URL: harness.url, IMP_TOKEN: ctx.rootToken },
  });

  const kept = await readImageByName(harness.db, 'toolbox');

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: CONFLICT: image toolbox is used by 2 imp(s)\n',
    code: 1,
  });

  expect(kept?.name).toBe('toolbox');
});

test('#templatesCommand removes a template once the imps that booted from it are gone', async () => {
  const ctx = await setupTest();

  const harness = await startTestImpd(ctx.stack, {
    dataDir: ctx.dataDir,
    rootToken: ctx.rootToken,
  });

  await harness.createTestImage('ubuntu');

  await createReadyImp(harness.client, { name: 'dev', image: 'ubuntu' });

  await harness.client.templates.create({ imp: 'dev', name: 'toolbox' });

  await createReadyImp(harness.client, { name: 'scratch', image: 'toolbox' });
  await createReadyImp(harness.client, { name: 'spare', image: 'toolbox' });

  await harness.client.imps.remove({ name: 'scratch' });
  await harness.client.imps.remove({ name: 'spare' });

  const result = await runCLIInProcess({
    args: ['templates', 'remove', 'toolbox', '--human'],
    env: { IMP_URL: harness.url, IMP_TOKEN: ctx.rootToken },
  });

  const images = await harness.client.images.list();

  expect(result).toStrictEqual({ stdout: '', stderr: '', code: 0 });
  expect(images.map((image) => image.name)).toStrictEqual(['ubuntu']);
});

test('#templatesCommand lists the templates with the imp each was made from, and leaves out the docker images', async () => {
  const ctx = await setupTest();

  const harness = await startTestImpd(ctx.stack, {
    dataDir: ctx.dataDir,
    rootToken: ctx.rootToken,
  });

  await harness.createTestImage('ubuntu');

  await createReadyImp(harness.client, { name: 'dev', image: 'ubuntu' });

  await harness.client.templates.create({ imp: 'dev', name: 'toolbox' });

  const result = await runCLIInProcess({
    args: ['templates', 'list', '--human'],
    env: { IMP_URL: harness.url, IMP_TOKEN: ctx.rootToken },
  });

  const received: unknown = result;

  expect(received).toStrictEqual({
    stdout: expect.stringMatching(
      /^NAME +ALIASES +REF +DIGEST +SIZE +PINNED\ntoolbox +- +imp:dev +\S+ +0 MiB +-\n$/v,
    ),
    stderr: '',
    code: 0,
  });
});

test('#templatesCommand writes the whole entry of each template as JSON', async () => {
  const ctx = await setupTest();

  const harness = await startTestImpd(ctx.stack, {
    dataDir: ctx.dataDir,
    rootToken: ctx.rootToken,
  });

  await harness.createTestImage('ubuntu');

  await createReadyImp(harness.client, { name: 'dev', image: 'ubuntu' });

  await harness.client.templates.create({ imp: 'dev', name: 'toolbox' });

  const result = await runCLIInProcess({
    args: ['templates', 'list'],
    env: { IMP_URL: harness.url, IMP_TOKEN: ctx.rootToken },
  });

  const listed: unknown = JSON.parse(result.stdout);

  expect({ ...result, stdout: listed }).toStrictEqual({
    stdout: [
      {
        id: expect.toBeString(),
        name: 'toolbox',
        ref: 'imp:dev',
        digest: expect.toBeString(),
        source: 'imp',
        createdAt: expect.toBeString(),
        sizeBytes: expect.toBeNumber(),
        arch: expect.toBeOneOf(['x86_64', 'arm64']),
        pinned: false,
        aliases: [],
      },
    ],
    stderr: '',
    code: 0,
  });
});

test('#templatesCommand refuses to remove a docker image as a template', async () => {
  const ctx = await setupTest();

  const harness = await startTestImpd(ctx.stack, {
    dataDir: ctx.dataDir,
    rootToken: ctx.rootToken,
  });

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(harness.db, image);

  const result = await runCLIInProcess({
    args: ['templates', 'remove', 'ubuntu', '--human'],
    env: { IMP_URL: harness.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: ubuntu is a docker image, not a template: use impz images remove\n',
    code: 2,
  });
});
