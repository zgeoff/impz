import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import { createImage } from '../../platform/db/create-image';
import { buildCredentialGoneError } from '../../platform/errors/build-credential-gone-error';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildStubHostCall } from '../../test-utils/identity/build-stub-host-call';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildStubImageCalls } from '../../test-utils/imps/build-stub-image-calls';
import { createImagesPart } from './create-images-part';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  return {
    client: harness.client,
    db: harness.db,
    buildClient: harness.buildClient,
    createTestImage: harness.createTestImage,
  };
}

test('#images.alias returns the image with its aliases', async () => {
  const ctx = await setupTest();
  const created = await ctx.createTestImage('base-1');

  await ctx.client.images.alias({ alias: 'stable', image: 'base-1' });

  const image = await ctx.client.images.alias({ alias: 'agent', image: 'base-1' });

  expect(image).toStrictEqual({
    id: created.id,
    name: 'base-1',
    ref: created.ref,
    digest: created.digest,
    source: 'oci',
    createdAt: created.createdAt,
    sizeBytes: created.sizeBytes,
    arch: created.arch,
    pinned: false,
    aliases: ['agent', 'stable'],
  });
});

test('#images.list returns the aliases of each image', async () => {
  const ctx = await setupTest();
  const first = await ctx.createTestImage('base-1');
  const second = await ctx.createTestImage('base-2');

  await ctx.client.images.alias({ alias: 'agent', image: 'base-1' });

  const images = await ctx.client.images.list();

  expect(images).toStrictEqual([
    {
      id: first.id,
      name: 'base-1',
      ref: first.ref,
      digest: first.digest,
      source: 'oci',
      createdAt: first.createdAt,
      sizeBytes: first.sizeBytes,
      arch: first.arch,
      pinned: false,
      aliases: ['agent'],
    },
    {
      id: second.id,
      name: 'base-2',
      ref: second.ref,
      digest: second.digest,
      source: 'oci',
      createdAt: second.createdAt,
      sizeBytes: second.sizeBytes,
      arch: second.arch,
      pinned: false,
      aliases: [],
    },
  ]);
});

test('#images.list lists two names of one digest as two images of one id, and shows the pin on both', async () => {
  const ctx = await setupTest();

  const one = await createImage(
    ctx.db,
    buildMockNewImage({ name: 'one', digest: 'sha256:1111', sizeBytes: 7 }),
  );

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'two', digest: 'sha256:1111', sizeBytes: 7 }),
  );

  await ctx.client.images.alias({ alias: 'agent', image: 'one' });
  await ctx.client.images.pin({ name: 'two' });

  const images = await ctx.client.images.list();

  expect(images.map((image) => [image.name, image.id, image.pinned, image.aliases])).toStrictEqual([
    ['one', one.id, true, ['agent']],
    ['two', one.id, true, []],
  ]);
});

test('#images.pin returns the aliases of the image it pins', async () => {
  const ctx = await setupTest();
  const created = await ctx.createTestImage('base-1');

  await ctx.client.images.alias({ alias: 'agent', image: 'base-1' });

  const image = await ctx.client.images.pin({ name: 'base-1' });

  expect(image).toStrictEqual({
    id: created.id,
    name: 'base-1',
    ref: created.ref,
    digest: created.digest,
    source: 'oci',
    arch: created.arch,
    createdAt: created.createdAt,
    sizeBytes: created.sizeBytes,
    pinned: true,
    aliases: ['agent'],
  });
});

test('#images.add of a template again returns the aliases of the image it replaces', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'dev', image: 'base-1' });

  await ctx.client.images.add({ imp: 'dev', name: 'tools' });
  await ctx.client.images.alias({ alias: 'agent', image: 'tools' });

  const image = await ctx.client.images.add({ imp: 'dev', name: 'tools' });

  expect(image).toStrictEqual({
    id: expect.toBeString(),
    name: 'tools',
    ref: expect.toBeString(),
    digest: expect.toBeString(),
    source: 'imp',
    createdAt: expect.toBeValidDate(),
    sizeBytes: expect.toBeNumber(),
    arch: readHostGuestArch(),
    pinned: false,
    aliases: ['agent'],
  });
});

test('#images.add tells a caller whose credential ends during the pull that it is gone', async () => {
  const credential = new AbortController();

  const calls = buildStubImageCalls();
  const call = buildStubHostCall(buildMockPrincipal(), credential.signal);

  const part = createImagesPart({
    ...calls,
    images: {
      ...calls.images,
      addImage: (_reference, _name, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => {
            reject(new Error('the pull was stopped'));
          });
        }),
    },
    requireLive: () => Promise.reject(buildCredentialGoneError()),
  });

  const adding = part.procedures.images.add(
    { ref: 'busybox:1.37' },
    { ...call, source: null, recordDetail: () => {} },
  );

  credential.abort();

  await expect(adding).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
});

test('#images.unalias removes the alias from the list', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');
  await ctx.client.images.alias({ alias: 'agent', image: 'base-1' });
  await ctx.client.images.unalias({ alias: 'agent' });

  const images = await ctx.client.images.list();

  expect(images.map((image) => image.aliases)).toStrictEqual([[]]);
});

test('#images.remove refuses an aliased image and names the alias, then removes it after unalias', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');
  await ctx.client.images.alias({ alias: 'agent', image: 'base-1' });

  const refused = ctx.client.images.remove({ name: 'base-1' });

  await expect(refused).rejects.toMatchObject({
    code: 'CONFLICT',
    message: 'image base-1 is pointed at by alias agent; remove it with image unalias first',
  });

  await ctx.client.images.unalias({ alias: 'agent' });

  await expect(ctx.client.images.remove({ name: 'base-1' })).resolves.toStrictEqual({});
});

test('#images.alias answers FORBIDDEN to a token limited to some imps', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const aliasing = ctx.buildClient(made.secret).images.alias({ alias: 'agent', image: 'base-1' });

  await expect(aliasing).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('#images.unalias answers FORBIDDEN to a token limited to some imps', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');
  await ctx.client.images.alias({ alias: 'agent', image: 'base-1' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const unaliasing = ctx.buildClient(made.secret).images.unalias({ alias: 'agent' });

  await expect(unaliasing).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('#images.alias answers CONFLICT for the name of an image', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');
  await ctx.createTestImage('base-2');

  await expect(ctx.client.images.alias({ alias: 'base-2', image: 'base-1' })).rejects.toMatchObject(
    {
      code: 'CONFLICT',
    },
  );
});

test('#images.alias without create moves an alias that exists to another image', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');
  await ctx.createTestImage('base-2');
  await ctx.client.images.alias({ alias: 'stable', image: 'base-1' });

  const moved = await ctx.client.images.alias({ alias: 'stable', image: 'base-2' });
  const images = await ctx.client.images.list();

  expect(moved.aliases).toStrictEqual(['stable']);

  expect(images.map((image) => [image.name, image.aliases])).toStrictEqual([
    ['base-1', []],
    ['base-2', ['stable']],
  ]);
});

test('#images.alias with create refuses an alias that exists and moves nothing', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');
  await ctx.createTestImage('base-2');
  await ctx.client.images.alias({ alias: 'stable', image: 'base-1' });

  const [refused] = await Promise.allSettled([
    ctx.client.images.alias({ alias: 'stable', image: 'base-2', create: true }),
  ]);

  expect(refused).toMatchObject({ status: 'rejected', reason: { code: 'CONFLICT' } });

  const images = await ctx.client.images.list();

  expect(images.map((image) => [image.name, image.aliases])).toStrictEqual([
    ['base-1', ['stable']],
    ['base-2', []],
  ]);
});

test('#images.alias with create sets an alias that is new', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  const image = await ctx.client.images.alias({
    alias: 'stable',
    image: 'base-1',
    create: true,
  });

  expect(image.aliases).toStrictEqual(['stable']);
});

test('#images.alias answers NOT_FOUND for an image that does not exist', async () => {
  const ctx = await setupTest();

  await expect(ctx.client.images.alias({ alias: 'agent', image: 'missing' })).rejects.toMatchObject(
    {
      code: 'NOT_FOUND',
    },
  );
});

test('#images.unalias answers NOT_FOUND for an alias that does not exist', async () => {
  const ctx = await setupTest();

  await expect(ctx.client.images.unalias({ alias: 'agent' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

test('#images.add of a template refuses a name an alias holds', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');
  await ctx.client.images.alias({ alias: 'agent', image: 'base-1' });

  await createReadyImp(ctx.client, { name: 'dev', image: 'base-1' });

  const adding = ctx.client.images.add({ imp: 'dev', name: 'agent' });

  await expect(adding).rejects.toMatchObject({ code: 'CONFLICT' });
});
