import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildStubRestic } from './build-stub-restic';
import { createSampleRepository } from './create-sample-repository';

test('it fills a repository with the backup that a release wrote', async () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'impd-sample-test-'));

  onTestFinished(() => {
    rmSync(repoDir, { recursive: true, force: true });
  });

  await createSampleRepository({ release: 'v9.0.0-rc', repoDir });

  const points = await buildStubRestic({ repoDir, now: () => new Date(0) }).restic.listSnapshots();

  expect(points.map((point) => point.id)).toStrictEqual(['v9.0.0-rc']);

  expect(readdirSync(join(repoDir, 'v9.0.0-rc')).toSorted()).toStrictEqual([
    'database',
    'images',
    'imps',
    'manifest.json',
  ]);
});
