import { expect, onTestFinished, test } from 'bun:test';
import { createImpClient } from '@impz/client';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from './start-test-impd';
import { TEST_TOKEN } from './test-token';

// an impd whose guest records each command
async function setupTest() {
  const argvs: string[] = [];

  const impd = await startTestImpd({
    guest: {
      exec: (run) => {
        argvs.push(run.argv.join(' '));

        return { code: 0 };
      },
    },
  });

  onTestFinished(impd.stop);

  // a registry digest, for the images a test stubs
  return { impd, argvs, digest: `sha256:${'a'.repeat(64)}` };
}

test('it serves impd at its url to a client that holds its token', async () => {
  const ctx = await setupTest();

  await ctx.impd.seedImage('ubuntu');

  await createReadyImp(ctx.impd.client, { name: 'box', image: 'ubuntu' });

  const response = await fetch(`${ctx.impd.url}/health`);
  const imps = await ctx.impd.client.imps.list();

  expect(response.status).toBe(200);
  expect(imps.map((imp) => imp.name)).toStrictEqual(['box']);
});

test('it fails to fire a ticker that impd does not wait on', async () => {
  const ctx = await setupTest();

  await expect(ctx.impd.fireTicker('no-such-ticker')).rejects.toThrow(
    'nothing waits on a timer named no-such-ticker',
  );
});

test('it stops impd, which then answers no request', async () => {
  const impd = await startTestImpd();

  const url = impd.url;

  await impd.stop();

  await expect(fetch(`${url}/health`)).rejects.toThrow();
});

test('it adds a stubbed image, which impd then lists with its reference and digest', async () => {
  const ctx = await setupTest();

  ctx.impd.stubImage('registry.example/tools:1', { digest: ctx.digest });

  await ctx.impd.client.images.add({ name: 'tools', ref: 'registry.example/tools:1' });

  const images = await ctx.impd.client.images.list();

  const added = images.find((image) => image.name === 'tools');

  expect(added).toMatchObject({ ref: 'registry.example/tools:1', digest: ctx.digest });
});

test('it creates an imp from an added image and runs a command in it', async () => {
  const ctx = await setupTest();

  ctx.impd.stubImage('registry.example/tools', { digest: ctx.digest });

  await ctx.impd.client.images.add({ name: 'tools', ref: 'registry.example/tools' });

  await createReadyImp(ctx.impd.client, { name: 'tooled', image: 'tools' });

  await ctx.impd.client.run('tooled', ['true']);

  // the builder's own commands never reach the test's handler
  expect(ctx.argvs).toStrictEqual(['true']);
});

test('it adds an image and creates an imp from it on disks smaller than a real image needs', async () => {
  const impd = await startTestImpd({ env: { IMP_BUILD_DISK_GIB: '1' } });

  onTestFinished(impd.stop);

  impd.stubImage('registry.example/tools:1', { digest: `sha256:${'a'.repeat(64)}` });

  await impd.client.images.add({ name: 'tools', ref: 'registry.example/tools:1' });

  const imp = await createReadyImp(impd.client, { name: 'small', image: 'tools', diskMib: 1024 });

  expect(imp.state).toBe('running');
});

test('it leaves no builder imp, and an imp that ran before the add still runs', async () => {
  const ctx = await setupTest();

  await ctx.impd.seedImage('ubuntu');

  await createReadyImp(ctx.impd.client, { name: 'box', image: 'ubuntu' });

  ctx.impd.stubImage('registry.example/tools:1', { digest: ctx.digest });

  await ctx.impd.client.images.add({ name: 'tools', ref: 'registry.example/tools:1' });

  const imps = await ctx.impd.client.imps.list();

  expect(imps.map((imp) => [imp.name, imp.state])).toStrictEqual([['box', 'running']]);
});

test('it lists no builder image before an add needs one, stubbed or not', async () => {
  const ctx = await setupTest();

  await ctx.impd.seedImage('ubuntu');

  ctx.impd.stubImage('registry.example/tools:1', { digest: ctx.digest });

  const images = await ctx.impd.client.images.list();

  expect(images.map((image) => image.name)).toStrictEqual(['ubuntu']);
});

test('it fails an add of a reference that no test stubbed as a missing image', async () => {
  const ctx = await setupTest();

  const adding = ctx.impd.client.images.add({ name: 'none', ref: 'registry.example/none:1' });

  await expect(adding).rejects.toThrow(
    'the pull of registry.example/none:1 in the builder failed: Error response from daemon: manifest for registry.example/none:1 not found',
  );
});

test('it refuses an add under the builder image’s name', async () => {
  const ctx = await setupTest();

  ctx.impd.stubImage('registry.example/tools:1', { digest: ctx.digest });

  const adding = ctx.impd.client.images.add({
    name: 'imp-builder',
    ref: 'registry.example/tools:1',
  });

  await expect(adding).rejects.toThrow("the image name imp-builder is impd's");
});

test('it refuses an add from a token that may not add images', async () => {
  const ctx = await setupTest();

  ctx.impd.stubImage('registry.example/tools:1', { digest: ctx.digest });

  const created = await ctx.impd.client.tokens.create({ name: 'reader', scope: 'read' });

  const reader = createImpClient({ url: ctx.impd.url, token: created.secret });
  const adding = reader.images.add({ name: 'tools', ref: 'registry.example/tools:1' });

  await expect(adding).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('it adds a stubbed image through impd’s own API, past the proxy', async () => {
  const ctx = await setupTest();

  ctx.impd.stubImage('registry.example/tools:1', { digest: ctx.digest });

  const direct = createImpClient({ url: ctx.impd.impdUrl, token: TEST_TOKEN });

  const image = await direct.images.add({ name: 'tools', ref: 'registry.example/tools:1' });

  expect(image.digest).toBe(ctx.digest);
});

test('it adds again after a test deleted every image, the builder’s too', async () => {
  const ctx = await setupTest();

  ctx.impd.stubImage('registry.example/tools:1', { digest: ctx.digest });

  await ctx.impd.client.images.add({ name: 'tools', ref: 'registry.example/tools:1' });
  await ctx.impd.client.images.remove({ name: 'tools' });
  await ctx.impd.client.images.remove({ name: 'imp-builder' });

  const image = await ctx.impd.client.images.add({
    name: 'tools',
    ref: 'registry.example/tools:1',
  });

  expect(image.digest).toBe(ctx.digest);
});

test('it lists the stubbed digest of an image whose reference pins an index', async () => {
  const ctx = await setupTest();

  const ref = `registry.example/tools@sha256:${'b'.repeat(64)}`;

  ctx.impd.stubImage(ref, { digest: ctx.digest });

  const image = await ctx.impd.client.images.add({ name: 'tools', ref });

  expect(image).toMatchObject({ ref, digest: ctx.digest });
});

test.each([
  { name: 'the same reference', ref: `registry.example/tools@sha256:${'b'.repeat(64)}` },
  { name: 'a tag at that digest', ref: 'registry.example/tools:1' },
])('it lists a later stub of $name over an earlier index', async (row) => {
  const ctx = await setupTest();

  const digest = `sha256:${'b'.repeat(64)}`;

  ctx.impd.stubImage(`registry.example/tools@${digest}`, { digest: ctx.digest });
  ctx.impd.stubImage(row.ref, { digest });

  const image = await ctx.impd.client.images.add({ name: 'tools', ref: row.ref });

  expect(image.digest).toBe(digest);
});

test('it fails an unstubbed add from a stream on a fresh impd as a missing image', async () => {
  const ctx = await setupTest();

  const stream = await ctx.impd.client.images.addStream({
    name: 'none',
    ref: 'registry.example/none:1',
  });

  await expect(Array.fromAsync(stream)).rejects.toThrow(
    'manifest for registry.example/none:1 not found',
  );
});

test('it fails an unstubbed add past the proxy on a fresh impd as a missing image', async () => {
  const ctx = await setupTest();

  const direct = createImpClient({ url: ctx.impd.impdUrl, token: TEST_TOKEN });
  const adding = direct.images.add({ name: 'none', ref: 'registry.example/none:1' });

  await expect(adding).rejects.toThrow('manifest for registry.example/none:1 not found');
});

test('it adds again past the proxy after a test deleted the builder image', async () => {
  const ctx = await setupTest();

  const direct = createImpClient({ url: ctx.impd.impdUrl, token: TEST_TOKEN });

  ctx.impd.stubImage('registry.example/tools:1', { digest: ctx.digest });

  await direct.images.add({ name: 'tools', ref: 'registry.example/tools:1' });
  await direct.images.remove({ name: 'tools' });
  await direct.images.remove({ name: 'imp-builder' });

  const image = await direct.images.add({ name: 'tools', ref: 'registry.example/tools:1' });

  expect(image.digest).toBe(ctx.digest);
});

test('it adds a template with no builder image', async () => {
  const ctx = await setupTest();

  await ctx.impd.seedImage('ubuntu');

  await createReadyImp(ctx.impd.client, { name: 'box', image: 'ubuntu' });

  await ctx.impd.client.templates.create({ name: 'template', imp: 'box', waitSeconds: 25 });

  const images = await ctx.impd.client.images.list();

  expect(images.map((image) => image.name).toSorted()).toStrictEqual(['template', 'ubuntu']);
});

test('it refuses an add with no builder image', async () => {
  const ctx = await setupTest();

  const adding = ctx.impd.client.images.add({
    name: 'imp-builder',
    ref: 'registry.example/tools:1',
  });

  await expect(adding).rejects.toThrow("the image name imp-builder is impd's");

  const images = await ctx.impd.client.images.list();

  expect(images).toStrictEqual([]);
});
