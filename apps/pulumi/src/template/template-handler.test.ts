import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { buildUrn } from '../test-utils/build-urn';
import { findOut } from '../test-utils/find-out';
import { startTestProvider } from '../test-utils/start-test-provider';
import { UNKNOWN } from '../values';

async function setupTest() {
  const started = await startTestProvider();

  onTestFinished(started.impd.stop);

  await started.provider.configure({ url: started.impd.url });
  await started.impd.seedImage('base');

  await createReadyImp(started.impd.client, { name: 'builder', image: 'base' });

  return { ...started, urn: buildUrn('Template', 'toolchain') };
}

test('it copies the disk of the imp into an image, and keeps its digest', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(ctx.urn, {
    name: 'toolchain',
    imp: 'builder',
    triggers: ['v1'],
  });

  const images = await ctx.impd.client.images.list();

  const template = images.find((image) => image.name === 'toolchain');

  expect(created.id).toBe('toolchain');
  expect(template?.source).toBe('imp');

  expect(created.outs).toStrictEqual({
    name: 'toolchain',
    imp: 'builder',
    triggers: ['v1'],
    digest: template?.digest,
  });
});

test('it fails a create for an imp that does not exist, with the code of impd', async () => {
  const ctx = await setupTest();

  await expect(ctx.provider.create(ctx.urn, { name: 'toolchain', imp: 'missing' })).rejects.toThrow(
    'templates.create with NOT_FOUND',
  );
});

test('it fails a create whose copy impd could not finish, with the code of impd', async () => {
  const ctx = await setupTest();

  await expect(ctx.provider.create(ctx.urn, { name: 'base', imp: 'builder' })).rejects.toThrow(
    'templates.create with CONFLICT',
  );
});

test('it takes a fresh copy under the same name when the triggers change', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(ctx.urn, {
    name: 'toolchain',
    imp: 'builder',
    triggers: ['v1'],
  });

  const next = { name: 'toolchain', imp: 'builder', triggers: ['v2'] };

  const diff = await ctx.provider.diff('toolchain', ctx.urn, created.outs, next);
  const updated = await ctx.provider.update('toolchain', ctx.urn, created.outs, next);
  const images = await ctx.impd.client.images.list();

  expect(diff).toStrictEqual({ changes: true, replaces: [], deleteBeforeReplace: true });
  expect(images.filter((image) => image.name === 'toolchain')).toHaveLength(1);
  expect(findOut(updated.outs, 'triggers')).toStrictEqual(['v2']);
  expect(ctx.impd.calls.filter((call) => call.procedure === 'templates/create')).toHaveLength(2);
});

test('it reports no change for the same imp and triggers', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(ctx.urn, {
    name: 'toolchain',
    imp: 'builder',
    triggers: ['v1'],
  });

  const diff = await ctx.provider.diff('toolchain', ctx.urn, created.outs, {
    name: 'toolchain',
    imp: 'builder',
    triggers: ['v1'],
  });

  expect(diff.changes).toBe(false);
});

test('it replaces a template whose name changes', async () => {
  const ctx = await setupTest();

  const diff = await ctx.provider.diff(
    'toolchain',
    ctx.urn,
    { name: 'toolchain', imp: 'builder', triggers: ['v1'] },
    { name: 'other', imp: 'builder', triggers: ['v1'] },
  );

  expect(diff.replaces).toStrictEqual(['name']);
});

test('it reads the digest of the template, and reports a deleted template as gone', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(ctx.urn, {
    name: 'toolchain',
    imp: 'builder',
    triggers: ['v1'],
  });

  const present = await ctx.provider.read('toolchain', ctx.urn, created.outs);

  await ctx.impd.client.images.remove({ name: 'toolchain' });

  const gone = await ctx.provider.read('toolchain', ctx.urn, created.outs);

  expect(present.props).toStrictEqual(created.outs);
  expect(gone.id).toBe('');
});

test('it deletes the template, and succeeds when it is gone', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(ctx.urn, {
    name: 'toolchain',
    imp: 'builder',
    triggers: ['v1'],
  });

  await ctx.provider.delete('toolchain', ctx.urn, created.outs);

  await expect(ctx.provider.delete('toolchain', ctx.urn, created.outs)).resolves.toBeUndefined();
});

test('it fails a delete with a clear diagnostic while an imp uses the template', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(ctx.urn, {
    name: 'toolchain',
    imp: 'builder',
    triggers: ['v1'],
  });

  await createReadyImp(ctx.impd.client, { name: 'from-template', image: 'toolchain' });

  await expect(ctx.provider.delete('toolchain', ctx.urn, created.outs)).rejects.toThrow(
    'an imp or an alias still uses it',
  );
});

test('it calls no procedure in a preview, and answers the digest as unknown', async () => {
  const ctx = await setupTest();

  const before = ctx.impd.calls.length;

  const created = await ctx.provider.create(
    ctx.urn,
    { name: 'toolchain', imp: 'builder', triggers: ['v1'] },
    true,
  );

  expect(ctx.impd.calls.length).toBe(before);
  expect(findOut(created.outs, 'digest')).toBe(UNKNOWN);
});

test('it reads the imp of a template that pulumi import adopts', async () => {
  const ctx = await setupTest();

  await ctx.impd.client.templates.create({ imp: 'builder', name: 'toolchain', waitSeconds: 25 });

  const read = await ctx.provider.read('toolchain', ctx.urn, {});

  expect(read.inputs).toStrictEqual({ name: 'toolchain', imp: 'builder' });
});

test('it reports an OCI image of the same name as gone', async () => {
  const ctx = await setupTest();

  const read = await ctx.provider.read('base', buildUrn('Template', 'base'), {
    name: 'base',
    imp: 'builder',
  });

  expect(read.id).toBe('');
});

test('it shows a template that someone copied again from another imp as a changed imp', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.impd.client, { name: 'other', image: 'base' });

  const inputs = { name: 'toolchain', imp: 'builder' };

  const created = await ctx.provider.create(ctx.urn, inputs);

  await ctx.impd.client.templates.create({ imp: 'other', name: 'toolchain', waitSeconds: 25 });

  const read = await ctx.provider.read('toolchain', ctx.urn, created.outs);
  const diff = await ctx.provider.diff('toolchain', ctx.urn, read.props, inputs);

  expect(findOut(read.inputs, 'imp')).toBe('other');
  expect(diff.changes).toBe(true);
});

test('it keeps an Image from reading a template of the same name as its own', async () => {
  const ctx = await setupTest();

  await ctx.impd.client.templates.create({ imp: 'builder', name: 'toolchain', waitSeconds: 25 });

  const read = await ctx.provider.read('toolchain', buildUrn('Image', 'toolchain'), {});

  expect(read.id).toBe('');
});
