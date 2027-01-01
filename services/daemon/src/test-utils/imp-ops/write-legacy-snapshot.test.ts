import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportImp } from '../../core/definition/export-imp';
import { parseBackupManifest } from '../../features/backups/parse-backup-manifest';
import { buildMockDefinition } from '../imps/build-mock-definition';
import { buildMockSavedImp } from '../imps/build-mock-saved-imp';
import { buildStubManifestDeps } from './build-stub-manifest-deps';
import { writeLegacySnapshot } from './write-legacy-snapshot';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'impd-legacy-snapshot-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const manifestPath = join(directory, 'manifest.json');

  const copy = exportImp(
    'kept',
    buildMockDefinition({ name: 'marble', needsDiskGrow: false, coldBoots: [], isBackedUp: true }),
    {
      checkpoints: { pins: 0, list: [] },
      'network-policy': { mode: 'box', allow: ['github.com'], networks: [] },
      grants: { grants: ['gh'], filteredGrants: [], scopedGrants: [] },
    },
  );

  const imp = buildMockSavedImp({ id: 'imp-1', copy: copy.toJson() });

  writeFileSync(
    manifestPath,
    JSON.stringify({
      version: 2,
      imps: [imp],
      excluded: [{ id: 'imp-2', project: null, name: 'scratch' }],
      skipped: [],
      hostParts: {
        images: {
          value: [
            {
              filesID: 'im-1',
              name: 'cedar',
              ref: 'cedar:latest',
              digest: 'sha256:cedar',
              source: 'oci',
              sourceImp: null,
              arch: 'x86_64',
              sizeBytes: 6,
            },
          ],
          files: [
            {
              id: 'im-1',
              path: 'images/cedar/rootfs.ext4',
              origin: null,
              wasPending: false,
              diskBytes: 4096,
              usedBytes: 512,
              createdAtMs: 1,
            },
          ],
        },
      },
      database: { path: 'database/impd.sqlite', sizeBytes: 9 },
    }),
  );

  return {
    directory,
    copy,
    readManifest: (): unknown => {
      const stored = readFileSync(manifestPath, 'utf8');

      return JSON.parse(stored);
    },
  };
}

test('it rewrites the manifest as version 1, which says the same about the imp', () => {
  const ctx = setupTest();

  writeLegacySnapshot(ctx.directory);

  const stored = ctx.readManifest();
  const manifest = parseBackupManifest(stored, buildStubManifestDeps());

  expect(stored).toMatchObject({ version: 1, excluded: [{ id: 'imp-2', name: 'scratch' }] });

  expect(manifest.imps).toMatchObject([
    {
      image: { kind: 'saved', image: { digest: 'sha256:cedar' } },
      copy: { definition: ctx.copy.definition, parts: ctx.copy.parts, left: [] },
    },
  ]);

  expect(manifest.legacyDatabase).toStrictEqual({ path: 'database/impd.sqlite', sizeBytes: 9 });
});

test('it writes the edited manifest', () => {
  const ctx = setupTest();

  writeLegacySnapshot(ctx.directory, (manifest) => ({ ...manifest, runId: 'edited' }));

  expect(ctx.readManifest()).toMatchObject({ version: 1, runId: 'edited' });
});
