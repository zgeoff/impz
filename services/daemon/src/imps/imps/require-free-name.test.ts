import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createImp } from '../../platform/db/list-imps';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { runSql } from '../../test-utils/platform/run-sql';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { requireFreeName, requireNoImpNamedLikeApiHost } from './require-free-name';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return startTestImpd(stack).then((ctx) =>
    Object.assign(ctx, {
      https: {
        domain: 'imp.example.com',
        apiHost: 'dash.imp.example.com',
        httpsPort: 443,
        public: null,
      },
    }),
  );
}

test('it refuses an imp named like the label of the API host', async () => {
  const ctx = await setupTest();

  expect(() => {
    requireFreeName(ctx.https, 'dash');
  }).toThrow(
    "imp name dash is taken: dash.imp.example.com serves impd's API and dashboard (IMP_API_HOST), so an imp served at dash would share its host; choose another name",
  );
});

test('it refuses a service whose address is the label of the API host', async () => {
  const ctx = await setupTest();

  expect(() => {
    requireFreeName({ ...ctx.https, apiHost: 'web--shop.imp.example.com' }, 'shop', null, {
      web: 3000,
    });
  }).toThrow(
    "service web of imp shop cannot have an address: web--shop.imp.example.com serves impd's API and dashboard (IMP_API_HOST); choose another service or imp name",
  );
});

test('it allows any other name', async () => {
  const ctx = await setupTest();

  expect(() => {
    requireFreeName(ctx.https, 'dev');
  }).not.toThrow();
});

test('it allows every name when the API is on the bare domain', async () => {
  const ctx = await setupTest();

  expect(() => {
    requireFreeName({ ...ctx.https, apiHost: ctx.https.domain }, 'dash');
  }).not.toThrow();
});

test('it allows every name when HTTPS is off', () => {
  expect(() => {
    requireFreeName(null, 'dash');
  }).not.toThrow();
});

test('it refuses to start when an imp already has the name of the API host', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dash' });

  const failure = await requireNoImpNamedLikeApiHost(ctx.db, ctx.https).catch(
    (error: unknown) => error,
  );

  expect(failure).toStrictEqual(
    new Error(
      'IMP_API_HOST dash.imp.example.com is the hostname of the imp dash; destroy that imp, or choose another host',
    ),
  );
});

test('it starts when no imp has the name of the API host', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });

  const outcome = await requireNoImpNamedLikeApiHost(ctx.db, ctx.https).then(() => 'started');

  expect(outcome).toBe('started');
});

test('it starts when only an abandoned incoming move holds the name of the API host', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'dash',
      imageName: image.name,
      imageArtifactId: image.id,
      moveState: 'receiving',
    }),
  );

  const outcome = await requireNoImpNamedLikeApiHost(ctx.db, ctx.https).then(() => 'started');

  expect(outcome).toBe('started');
});

test('it refuses an imp in a project whose host label is the label of the API host', async () => {
  const ctx = await setupTest();

  expect(() => {
    requireFreeName({ ...ctx.https, apiHost: 'dash--shop.imp.example.com' }, 'dash', 'shop');
  }).toThrow('so an imp served at dash--shop would share its host; choose another name');
});

test('it allows an imp in a project whose name alone is the label of the API host', async () => {
  const ctx = await setupTest();

  expect(() => {
    requireFreeName(ctx.https, 'dash', 'shop');
  }).not.toThrow();
});

test('it refuses to start when an imp in a project has the label of the API host', async () => {
  const ctx = await setupTest();

  await seedProjectImp(ctx, { name: 'dash', project: 'shop' });

  const failure = await requireNoImpNamedLikeApiHost(ctx.db, {
    ...ctx.https,
    apiHost: 'dash--shop.imp.example.com',
  }).catch((error: unknown) => error);

  expect(failure).toStrictEqual(
    new Error(
      'IMP_API_HOST dash--shop.imp.example.com is the hostname of the imp shop/dash; destroy that imp, or choose another host',
    ),
  );
});

test('it refuses to start when a live imp shares the API host label with an abandoned incoming move listed first', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const abandoned = await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'abandoned',
      imageName: image.name,
      imageArtifactId: image.id,
      moveState: 'receiving',
    }),
  );

  await seedProjectImp(ctx, { name: 'dash', project: 'shop' });

  // a row from before impd refused a shared label
  await runSql(ctx.db, "UPDATE imps SET name = 'dash--shop' WHERE id = ?", [abandoned.id]);

  const failure = await requireNoImpNamedLikeApiHost(ctx.db, {
    ...ctx.https,
    apiHost: 'dash--shop.imp.example.com',
  }).catch((error: unknown) => error);

  expect(failure).toStrictEqual(
    new Error(
      'IMP_API_HOST dash--shop.imp.example.com is the hostname of the imp shop/dash; destroy that imp, or choose another host',
    ),
  );
});
