import { expect, test } from 'bun:test';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { readImpsByLabel } from './read-imps-by-label';

test('#readImpsByLabel reads an imp in a project at its host label', async () => {
  const ctx = await createTestDatabase();
  const imp = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });
  const read = await readImpsByLabel(ctx.db, 'pr-142--shop');

  expect(read).toStrictEqual([imp]);
});

test('#readImpsByLabel reads an imp in a project at no label that is its bare name', async () => {
  const ctx = await createTestDatabase();

  await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const read = await readImpsByLabel(ctx.db, 'pr-142');

  expect(read).toStrictEqual([]);
});

test('#readImpsByLabel reads an imp with no project at its name, though a project imp shares it', async () => {
  const ctx = await createTestDatabase();
  const plain = await seedProjectImp(ctx, { name: 'pr-142' });

  await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const read = await readImpsByLabel(ctx.db, 'pr-142');

  expect(read).toStrictEqual([plain]);
});

test('#readImpsByLabel reads an imp with no project whose name holds a doubled hyphen', async () => {
  const ctx = await createTestDatabase();
  const imp = await seedProjectImp(ctx, { name: 'pr--shop' });
  const read = await readImpsByLabel(ctx.db, 'pr--shop');

  expect(read).toStrictEqual([imp]);
});

test('#readImpsByLabel reads no imp for a label nothing holds', async () => {
  const ctx = await createTestDatabase();

  await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const read = await readImpsByLabel(ctx.db, 'pr-142--blog');

  expect(read).toStrictEqual([]);
});
