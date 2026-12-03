import { expect, test } from 'bun:test';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createTestArtifacts } from './create-test-artifacts';
import { readArtifactInvariantBreaks } from './read-artifact-invariant-breaks';
import { seedDeclaredParts } from './seed-declared-parts';

async function setupTest() {
  const ctx = await createTestArtifacts();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  return ctx;
}

test('it reports nothing for a held artifact with its files', async () => {
  const ctx = await setupTest();

  await ctx.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'imp:imp-a',
  });

  const breaks = await readArtifactInvariantBreaks(ctx);

  expect(breaks).toStrictEqual([]);
});

test('it reports a held artifact whose files are gone', async () => {
  const ctx = await setupTest();

  const created = await ctx.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'imp:imp-a',
  });

  const artifact = ctx.requireCreated(created);

  rmSync(join(ctx.dataDir, 'artifacts', artifact.storageKey), { recursive: true });

  const breaks = await readArtifactInvariantBreaks(ctx);

  expect(breaks).toStrictEqual([
    `artifact ${artifact.id} is tagged or held and its disk part is gone`,
  ]);
});

test('it reports a held artifact whose declared memory part is missing', async () => {
  const ctx = await setupTest();
  const artifact = await seedDeclaredParts(ctx, ['disk', 'mem']);
  const breaks = await readArtifactInvariantBreaks(ctx);

  expect(breaks).toStrictEqual([
    `artifact ${artifact.id} is tagged or held and its mem part is gone`,
  ]);
});

test('it reports nothing for a folder that no row names, because the sweep takes it', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.dataDir, 'artifacts', 'img-orphan'), { recursive: true });

  const breaks = await readArtifactInvariantBreaks(ctx);

  expect(breaks).toStrictEqual([]);
  expect(ctx.readStoredKeys()).toStrictEqual([]);
});
