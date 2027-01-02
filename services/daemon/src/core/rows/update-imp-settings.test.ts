import { expect, test } from 'bun:test';
import { createImage } from '../../impd/images/create-image';
import { buildMockNewImp } from '../../test-utils/core/build-mock-new-imp';
import { requireAnswer } from '../../test-utils/core/require-answer';
import { createImp } from '../../test-utils/platform/create-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import { buildMockNewImage } from '../../test-utils/services/build-mock-new-image';
import { buildRefused } from '../tables/refused';
import { readImpById } from './list-imps';
import { updateImpSettings } from './update-imp-settings';

test('#updateImpSettings changes the CPU, the vcpus and the port', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, vcpus: 1 }),
  );

  const updated = await updateImpSettings(ctx.db, imp.id, {
    cpu: { limit: 1.5, weight: 200 },
    vcpus: 4,
    httpPort: 3000,
  });

  expect(updated).toMatchObject({ cpu: { limit: 1.5, weight: 200 }, vcpus: 4, httpPort: 3000 });
});

test('#updateImpSettings moves an imp to a project and replaces its labels', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'pr-142',
      imageName: image.name,
      imageArtifactId: image.id,
      labels: { tier: 'web' },
    }),
  );

  const answer = await updateImpSettings(ctx.db, imp.id, {
    cpu: { limit: null, weight: 100 },
    vcpus: imp.vcpus,
    httpPort: imp.httpPort,
    project: 'shop',
    labels: { env: 'dev' },
  });

  const updated = requireAnswer(answer);

  expect({ project: updated.project, labels: updated.labels }).toStrictEqual({
    project: 'shop',
    labels: { env: 'dev' },
  });
});

test('#updateImpSettings leaves the project and labels alone when it is given neither', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'pr-142',
      project: 'shop',
      labels: { tier: 'web' },
      imageName: image.name,
      imageArtifactId: image.id,
    }),
  );

  const answer = await updateImpSettings(ctx.db, imp.id, {
    cpu: { limit: null, weight: 100 },
    vcpus: imp.vcpus,
    httpPort: 3000,
  });

  const updated = requireAnswer(answer);

  expect({ project: updated.project, labels: updated.labels }).toStrictEqual({
    project: 'shop',
    labels: { tier: 'web' },
  });
});

test('#updateImpSettings clears the project with null', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'pr-142',
      project: 'shop',
      imageName: image.name,
      imageArtifactId: image.id,
    }),
  );

  const answer = await updateImpSettings(ctx.db, imp.id, {
    cpu: { limit: null, weight: 100 },
    vcpus: imp.vcpus,
    httpPort: imp.httpPort,
    project: null,
  });

  const updated = requireAnswer(answer);

  expect(updated.project).toBeNull();
});

test.each([
  {
    title: 'a name taken in the new project',
    held: { name: 'pr-142', project: 'shop' },
    message: 'imp shop/pr-142 already exists',
  },
  {
    title: 'a host label another imp holds',
    held: { name: 'pr-142--shop', project: null },
    message:
      'imp shop/pr-142 would share its host label with another imp; choose another name or project',
  },
])('#updateImpSettings refuses $title and changes nothing', async (row) => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const base = { imageName: image.name, imageArtifactId: image.id };

  await createImp(ctx.db, buildMockNewImp({ ...base, ...row.held, slot: 0 }));

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ ...base, name: 'pr-142', slot: 1, ip: '10.66.0.3', labels: { tier: 'web' } }),
  );

  const head = await ctx.db.log.readHead();

  const answer = await updateImpSettings(ctx.db, imp.id, {
    cpu: { limit: null, weight: 100 },
    vcpus: imp.vcpus,
    httpPort: imp.httpPort,
    project: 'shop',
    labels: { env: 'dev' },
  });

  expect(answer).toStrictEqual(
    buildRefused('CONFLICT', row.message, { kind: 'imp', name: 'shop/pr-142' }),
  );

  const after = await readImpById(ctx.db, imp.id);
  const headAfter = await ctx.db.log.readHead();

  expect({ project: after?.project, labels: after?.labels }).toStrictEqual({
    project: null,
    labels: { tier: 'web' },
  });

  expect(headAfter).toBe(head);
});

test('#updateImpSettings emits ImpChanged updated', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const head = await ctx.db.log.readHead();

  const answer = await updateImpSettings(ctx.db, imp.id, {
    cpu: { limit: null, weight: 100 },
    vcpus: 2,
    httpPort: 8080,
  });

  const updated = requireAnswer(answer);

  const logged = await readLoggedEvents(ctx.db, head);

  expect(logged).toStrictEqual([
    {
      ev: 'ImpChanged',
      imp: updated,
      reason: 'updated',
      was: imp,
      seq: head + 1,
      at: expect.any(Date),
    },
  ]);
});

test('#updateImpSettings logs the host label an imp held before a change of project', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'pr-142', imageName: image.name, imageArtifactId: image.id }),
  );

  const head = await ctx.db.log.readHead();

  const answer = await updateImpSettings(ctx.db, imp.id, {
    cpu: { limit: null, weight: 100 },
    vcpus: imp.vcpus,
    httpPort: imp.httpPort,
    project: 'shop',
  });

  const updated = requireAnswer(answer);

  const logged = await readLoggedEvents(ctx.db, head);

  expect(logged).toStrictEqual([
    {
      ev: 'ImpChanged',
      imp: updated,
      reason: 'updated',
      was: imp,
      fromHostLabel: 'pr-142',
      seq: head + 1,
      at: expect.any(Date),
    },
  ]);
});

test('#updateImpSettings logs no former host label for a change of project to the one the imp is in', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'pr-142',
      project: 'shop',
      imageName: image.name,
      imageArtifactId: image.id,
    }),
  );

  const head = await ctx.db.log.readHead();

  const answer = await updateImpSettings(ctx.db, imp.id, {
    cpu: { limit: null, weight: 100 },
    vcpus: imp.vcpus,
    httpPort: imp.httpPort,
    project: 'shop',
    labels: { env: 'dev' },
  });

  const updated = requireAnswer(answer);

  const logged = await readLoggedEvents(ctx.db, head);

  expect(logged).toStrictEqual([
    {
      ev: 'ImpChanged',
      imp: updated,
      reason: 'updated',
      was: imp,
      seq: head + 1,
      at: expect.any(Date),
    },
  ]);
});
