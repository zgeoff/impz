import { expect, test } from 'bun:test';
import { createImage } from '../../services/images/storage/create-image';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { createImp } from '../../test-utils/platform/create-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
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

  const updated = await updateImpSettings(ctx.db, imp.id, {
    cpu: { limit: null, weight: 100 },
    vcpus: imp.vcpus,
    httpPort: imp.httpPort,
    project: 'shop',
    labels: { env: 'dev' },
  });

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

  const updated = await updateImpSettings(ctx.db, imp.id, {
    cpu: { limit: null, weight: 100 },
    vcpus: imp.vcpus,
    httpPort: 3000,
  });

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

  const updated = await updateImpSettings(ctx.db, imp.id, {
    cpu: { limit: null, weight: 100 },
    vcpus: imp.vcpus,
    httpPort: imp.httpPort,
    project: null,
  });

  expect(updated.project).toBeNull();
});

test.each([
  {
    title: 'a name taken in the new project',
    held: { name: 'pr-142', project: 'shop' },
    column: 'name',
  },
  {
    title: 'a host label another imp holds',
    held: { name: 'pr-142--shop', project: null },
    column: 'label',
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

  await expect(
    updateImpSettings(ctx.db, imp.id, {
      cpu: { limit: null, weight: 100 },
      vcpus: imp.vcpus,
      httpPort: imp.httpPort,
      project: 'shop',
      labels: { env: 'dev' },
    }),
  ).rejects.toMatchObject({ name: 'ImpClashError', column: row.column });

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

  const updated = await updateImpSettings(ctx.db, imp.id, {
    cpu: { limit: null, weight: 100 },
    vcpus: 2,
    httpPort: 8080,
  });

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

  const updated = await updateImpSettings(ctx.db, imp.id, {
    cpu: { limit: null, weight: 100 },
    vcpus: imp.vcpus,
    httpPort: imp.httpPort,
    project: 'shop',
  });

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

  const updated = await updateImpSettings(ctx.db, imp.id, {
    cpu: { limit: null, weight: 100 },
    vcpus: imp.vcpus,
    httpPort: imp.httpPort,
    project: 'shop',
    labels: { env: 'dev' },
  });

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
