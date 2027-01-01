import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createImp } from '../../platform/db/list-imps';
import { createImage } from '../../services/images/storage/create-image';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { resolveImpName } from './resolve-imp-name';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return startTestImpd(stack).then((ctx) =>
    Object.assign(ctx, {
      https: {
        domain: 'imp.example.com',
        apiHost: 'imp-aaaa.imp.example.com',
        httpsPort: 443,
        public: null,
      },
    }),
  );
}

test('it keeps a requested name as it is', async () => {
  const ctx = await setupTest();

  const name = await resolveImpName({ db: ctx.db, config: { https: null } }, 'dev', {
    project: null,
  });

  expect(name).toBe('dev');
});

test('it skips a generated name that is the label of the API host', async () => {
  const ctx = await setupTest();

  const draws = [0, 0, 0, 0, 0.5, 0.5, 0.5, 0.5];

  const name = await resolveImpName(
    { db: ctx.db, config: { https: ctx.https } },
    undefined,
    { project: null },
    () => draws.shift() ?? 0.5,
  );

  expect(name).toStrictEqual('imp-ssss');
});

test('it generates the name that the draw gives when no API host is set', async () => {
  const ctx = await setupTest();

  const name = await resolveImpName(
    { db: ctx.db, config: { https: null } },
    undefined,
    { project: null },
    () => 0,
  );

  expect(name).toBe('imp-aaaa');
});

test('it skips a generated name that another imp in the project holds', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'imp-aaaa',
      project: 'shop',
      imageName: image.name,
      imageArtifactId: image.id,
    }),
  );

  const draws = [0, 0, 0, 0, 0.5, 0.5, 0.5, 0.5];

  const name = await resolveImpName(
    { db: ctx.db, config: { https: null } },
    undefined,
    { project: 'shop' },
    () => draws.shift() ?? 0.5,
  );

  expect(name).toBe('imp-ssss');
});

test('it keeps a generated name that only an imp in another project holds', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'imp-aaaa',
      project: 'blog',
      imageName: image.name,
      imageArtifactId: image.id,
    }),
  );

  const name = await resolveImpName(
    { db: ctx.db, config: { https: null } },
    undefined,
    { project: 'shop' },
    () => 0,
  );

  expect(name).toBe('imp-aaaa');
});

test('it skips a generated name that would serve a service at the label of the API host', async () => {
  const ctx = await setupTest();

  const draws = [0, 0, 0, 0, 0.5, 0.5, 0.5, 0.5];

  const name = await resolveImpName(
    {
      db: ctx.db,
      config: { https: { ...ctx.https, apiHost: 'web--imp-aaaa.imp.example.com' } },
    },
    undefined,
    { project: null, servicePorts: { web: 3000 } },
    () => draws.shift() ?? 0.5,
  );

  expect(name).toBe('imp-ssss');
});
