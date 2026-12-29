import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createImp } from '../../platform/db/list-imps';
import { readImpsByLabel } from '../../platform/db/read-imps-by-label';
import { readServiceByLabel } from '../../platform/db/read-service-by-label';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { runSql } from '../../test-utils/platform/run-sql';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { requireHttpsLabel } from './require-https-label';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack);

  const https = { domain: 'imp.example.com', apiHost: 'dash.imp.example.com' };

  return {
    ...ctx,
    https,
    requireLabel: (config: typeof https) =>
      requireHttpsLabel(config, {
        readImps: (label) => readImpsByLabel(ctx.db, label),
        readService: (label) => readServiceByLabel(ctx.db, label),
      }),
  };
}

test('it refuses to start when an imp already has the name of the API host', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dash' });

  const failure = await ctx.requireLabel(ctx.https).catch((error: unknown) => error);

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

  const outcome = await ctx.requireLabel(ctx.https).then(() => 'started');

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

  const outcome = await ctx.requireLabel(ctx.https).then(() => 'started');

  expect(outcome).toBe('started');
});

test('it refuses to start when an imp in a project has the label of the API host', async () => {
  const ctx = await setupTest();

  await seedProjectImp(ctx, { name: 'dash', project: 'shop' });

  const failure = await ctx
    .requireLabel({
      ...ctx.https,
      apiHost: 'dash--shop.imp.example.com',
    })
    .catch((error: unknown) => error);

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

  const failure = await ctx
    .requireLabel({
      ...ctx.https,
      apiHost: 'dash--shop.imp.example.com',
    })
    .catch((error: unknown) => error);

  expect(failure).toStrictEqual(
    new Error(
      'IMP_API_HOST dash--shop.imp.example.com is the hostname of the imp shop/dash; destroy that imp, or choose another host',
    ),
  );
});
