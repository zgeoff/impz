import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { parseCopy } from '../../core/definition/parse-copy';
import released from '../../test-utils/features/released-copies.json' with { type: 'json' };
import { LegacyManifestSchema } from './legacy-manifest';

test('it reads an image of a manifest from before guest architectures as x86_64', () => {
  const stored = `{"version":1,"runId":"run","createdAt":"2026-10-01T00:00:00Z","imps":[],
    "images":[{"name":"ubuntu","ref":"ubuntu:latest","digest":"sha256:ubuntu","sizeBytes":6,
    "dir":"images/ubuntu"}]}`;

  const manifest = LegacyManifestSchema.parse(JSON.parse(stored));

  expect(manifest.images.map((image) => image.arch)).toStrictEqual(['x86_64']);
});

test('it keeps the architecture an image of a manifest names', () => {
  const stored = `{"version":1,"runId":"run","createdAt":"2026-10-01T00:00:00Z","imps":[],
    "images":[{"name":"ubuntu","ref":"ubuntu:latest","digest":"sha256:ubuntu","arch":"arm64",
    "sizeBytes":6,"dir":"images/ubuntu"}]}`;

  const manifest = LegacyManifestSchema.parse(JSON.parse(stored));

  expect(manifest.images.map((image) => image.arch)).toStrictEqual(['arm64']);
});

test('it reads an imp from a manifest written before cloned digests with no cloned digest', () => {
  const result = LegacyManifestSchema.safeParse({
    version: 1,
    runId: 'run-1',
    createdAt: '2026-10-01T00:00:00.000Z',
    imps: [
      {
        id: 'imp-1',
        name: 'dev',
        imageDigest: 'sha256:base',
        vcpus: 1,
        memoryMib: 512,
        httpPort: 8080,
        state: 'stopped',
        synced: true,
        dir: 'imps/imp-1',
        disk: 'imps/imp-1/disk.ext4',
        checkpoints: [],
      },
    ],
    images: [],
  });

  expect(result.data?.imps[0]?.clonedDigest).toBeUndefined();
  expect(result.data?.imps[0]?.imageDigest).toBe('sha256:base');
});

test('it reads the cloned digest a manifest records for an imp', () => {
  const result = LegacyManifestSchema.safeParse({
    version: 1,
    runId: 'run-1',
    createdAt: '2026-10-01T00:00:00.000Z',
    imps: [
      {
        id: 'imp-1',
        name: 'dev',
        imageDigest: 'sha256:base',
        clonedDigest: 'sha256:older',
        vcpus: 1,
        memoryMib: 512,
        httpPort: 8080,
        state: 'stopped',
        synced: true,
        dir: 'imps/imp-1',
        disk: 'imps/imp-1/disk.ext4',
        checkpoints: [],
      },
    ],
    images: [],
  });

  expect(result.data?.imps[0]?.clonedDigest).toBe('sha256:older');
});

test('it drops an imp field it does not know, as a manifest from a newer impd holds', () => {
  const result = LegacyManifestSchema.safeParse({
    version: 1,
    runId: 'run-1',
    createdAt: '2026-10-01T00:00:00.000Z',
    imps: [
      {
        id: 'imp-1',
        name: 'dev',
        imageDigest: 'sha256:base',
        laterField: 'sha256:older',
        vcpus: 1,
        memoryMib: 512,
        httpPort: 8080,
        state: 'stopped',
        synced: true,
        dir: 'imps/imp-1',
        disk: 'imps/imp-1/disk.ext4',
        checkpoints: [],
      },
    ],
    images: [],
  });

  expect(result.success).toBeTrue();
  expect(result.data?.imps[0]).not.toContainKey('laterField');
});

test.each([
  { form: 'a manifest from before projects', imp: { name: 'pr' }, project: null },
  { form: 'a manifest with a null project', imp: { name: 'pr', project: null }, project: null },
  { form: 'a manifest with a project', imp: { name: 'pr-142', project: 'shop' }, project: 'shop' },
])('it reads $form', (row) => {
  const result = LegacyManifestSchema.safeParse({
    version: 1,
    runId: 'run-1',
    createdAt: '2026-10-01T00:00:00.000Z',
    imps: [
      {
        id: 'imp-1',
        imageDigest: 'sha256:base',
        vcpus: 1,
        memoryMib: 512,
        httpPort: 8080,
        state: 'stopped',
        synced: true,
        dir: 'imps/imp-1',
        disk: 'imps/imp-1/disk.ext4',
        checkpoints: [],
        ...row.imp,
      },
    ],
    images: [],
  });

  expect(result.data?.imps[0]?.project).toBe(row.project);
});

test.each([
  { form: 'a project with a capital', imp: { name: 'pr-142', project: 'Shop' } },
  { form: 'a project with a doubled hyphen', imp: { name: 'pr-142', project: 'sh--op' } },
  { form: 'a name of two characters in a project', imp: { name: 'pr', project: 'shop' } },
  { form: 'a doubled hyphen in a name in a project', imp: { name: 'pr--142', project: 'shop' } },
  { form: 'a name of 32 characters', imp: { name: 'a'.repeat(32), project: 'shop' } },
  { form: 'a name with a capital', imp: { name: 'Web', project: null } },
])('it refuses $form', (row) => {
  const result = LegacyManifestSchema.safeParse({
    version: 1,
    runId: 'run-1',
    createdAt: '2026-10-01T00:00:00.000Z',
    imps: [
      {
        id: 'imp-1',
        imageDigest: 'sha256:base',
        vcpus: 1,
        memoryMib: 512,
        httpPort: 8080,
        state: 'stopped',
        synced: true,
        dir: 'imps/imp-1',
        disk: 'imps/imp-1/disk.ext4',
        checkpoints: [],
        ...row.imp,
      },
    ],
    images: [],
  });

  expect(result.success).toBeFalse();
});

test.each(released.releases)('it reads the backup written by $tag', (row) => {
  const parsed = LegacyManifestSchema.safeParse(released.manifests[row.manifest]);

  invariant(parsed.success);

  const [imp] = parsed.data.imps;
  const [image] = parsed.data.images;

  invariant(imp && image);

  const copy = parseCopy('kept', { imp, imageName: image.name });

  invariant(!('kind' in copy));

  expect(copy.toJson()).toStrictEqual({
    version: 1,
    path: 'kept',
    definition: {
      name: 'marble',
      imageDigest: `sha256:${'a'.repeat(64)}`,
      imageName: 'isotope',
      project: 'lab',
      labels: { role: 'render' },
      owner: { iss: 'https://issuer.invalid', sub: 'subject-7' },
      vcpus: 3,
      memoryMib: 768,
      maxMemoryMib: 1536,
      cpuLimit: row.cpuLimit,
      cpuWeight: row.cpuWeight,
      diskBytes: 4_294_967_296,
      httpPort: 8765,
      servicePorts: row.ports,
      needsNewIdentity: true,
      needsDiskGrow: false,
      isBackedUp: true,
      coldBoots: [],
    },
    parts: {
      grants: {
        grants: [],
        filteredGrants: [],
        scopedGrants: [
          {
            secret: 'app',
            filter: null,
            scope: row.scope,
            clientId: 'Iv1.fake',
            permissions: { contents: 'read' },
            repoPins: null,
          },
        ],
      },
      checkpoints: { list: [{ label: 'seed', files: 'cp-a' }], pins: 0 },
      'network-policy': { mode: 'none', allow: [], networks: ['shale'] },
      leases: 0,
    },
    left: row.left,
  });
});
