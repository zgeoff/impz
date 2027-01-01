import { expect, test } from 'bun:test';
import { exportImp } from '../../core/definition/export-imp';
import { buildMockDefinition } from '../../test-utils/core/build-mock-definition';
import { buildMockSavedImp } from '../../test-utils/features/build-mock-saved-imp';
import { buildStubManifestDeps } from '../../test-utils/features/build-stub-manifest-deps';
import { ABSENT_IMAGE } from './constants';
import { parseBackupManifest } from './parse-backup-manifest';

test('it reads an imp with its image, its disk and its checkpoints', () => {
  const checkpoint = {
    id: 'cp-1',
    path: 'imps/imp-1/checkpoints/cp-1/rootfs.ext4',
    origin: 'imp-1',
    wasPending: false,
    diskBytes: 4096,
    usedBytes: 512,
    createdAtMs: 1,
  };

  const image = { filesID: 'im-1', name: 'cedar', digest: 'sha256:cedar', arch: 'arm64' } as const;

  const imageDisk = {
    id: 'im-1',
    path: 'images/cedar/rootfs.ext4',
    origin: null,
    wasPending: false,
    diskBytes: 4096,
    usedBytes: 512,
    createdAtMs: 1,
  };

  const copy = exportImp(
    'kept',
    buildMockDefinition({
      name: 'marble',
      project: 'lab',
      imageName: 'cedar',
      servicePorts: { api: 3000 },
      needsDiskGrow: true,
    }),
    { checkpoints: { pins: 0, list: [{ files: 'cp-1', label: 'seed' }] } },
  );

  const imp = buildMockSavedImp({ id: 'imp-1', copy: copy.toJson(), files: [checkpoint] });

  const manifest = parseBackupManifest(
    {
      version: 2,
      imps: [imp],
      excluded: [],
      skipped: [],
      hostParts: {
        images: {
          value: [image],
          files: [imageDisk],
        },
      },
      database: null,
    },
    buildStubManifestDeps(),
  );

  expect(manifest).toStrictEqual({
    imps: [
      {
        id: 'imp-1',
        name: 'marble',
        project: 'lab',
        servicePorts: { api: 3000 },
        copy: { ...copy, toJson: expect.any(Function) },
        image: { kind: 'saved', image },
        disk: imp.disk,
        checkpoints: [{ label: 'seed', disk: checkpoint }],
      },
    ],
    images: {
      images: [image],
      restore: expect.any(Function),
      restoreImage: expect.any(Function),
    },
    imageFiles: [imageDisk],
    partValues: {},
    excluded: [],
    skipped: [],
    legacyDatabase: null,
  });
});

test('it reads the imps that a run left out, with why it skipped each', () => {
  const manifest = parseBackupManifest(
    {
      version: 2,
      imps: [],
      excluded: [{ id: 'imp-1', project: null, name: 'scratch' }],
      skipped: [{ id: 'imp-2', project: 'lab', name: 'marble', why: 'being created' }],
      hostParts: {},
      database: null,
    },
    buildStubManifestDeps(),
  );

  expect({ excluded: manifest.excluded, skipped: manifest.skipped }).toStrictEqual({
    excluded: [{ id: 'imp-1', project: null, name: 'scratch' }],
    skipped: [{ id: 'imp-2', project: 'lab', name: 'marble', why: 'being created' }],
  });
});

test('it takes the files of an image only from the part of images', () => {
  const disk = {
    id: 'im-1',
    path: 'images/cedar/rootfs.ext4',
    origin: null,
    wasPending: false,
    diskBytes: 4096,
    usedBytes: 512,
    createdAtMs: 1,
  };

  const manifest = parseBackupManifest(
    {
      version: 2,
      imps: [],
      excluded: [],
      skipped: [],
      hostParts: {
        access: { value: [], files: [{ ...disk, path: 'other/rootfs.ext4' }] },
        images: { value: [], files: [disk] },
      },
      database: null,
    },
    buildStubManifestDeps(),
  );

  expect(manifest.imageFiles).toStrictEqual([disk]);
});

test('it refuses a part of images that has no list, and says to upgrade', () => {
  expect(() =>
    parseBackupManifest(
      {
        version: 2,
        imps: [],
        excluded: [],
        skipped: [],
        hostParts: { images: { value: null, files: [] } },
        database: null,
      },
      buildStubManifestDeps(),
    ),
  ).toThrow(
    "the part images of the backup can't be read, as when a newer impd wrote it: upgrade this host",
  );
});

test('it reads the parts of secrets and tokens', () => {
  const secrets = { value: [], files: [] };
  const access = { value: { tokens: [], keys: [] }, files: [] };

  const manifest = parseBackupManifest(
    {
      version: 2,
      imps: [],
      excluded: [],
      skipped: [],
      hostParts: { secrets, access },
      database: { path: 'database/impd.sqlite', sizeBytes: 1 },
    },
    buildStubManifestDeps(),
  );

  expect([manifest.partValues, manifest.legacyDatabase]).toStrictEqual([
    { secrets: [], access: { tokens: [], keys: [] } },
    null,
  ]);
});

test.each([
  { form: 'whose host held no copy of it', left: [ABSENT_IMAGE], image: { kind: 'absent' } },
  { form: 'that the backup holds no copy of', left: [], image: { kind: 'missing' } },
])('it reads an imp with an image $form', (row) => {
  const copy = exportImp('kept', buildMockDefinition({ imageName: 'gone' }), {}, row.left);

  const manifest = parseBackupManifest(
    {
      version: 2,
      imps: [buildMockSavedImp({ copy: copy.toJson() })],
      excluded: [],
      skipped: [],
      hostParts: {},
      database: null,
    },
    buildStubManifestDeps(),
  );

  expect(manifest.imps[0]?.image).toStrictEqual(row.image);
});

test('it refuses a manifest of a version this impd does not know, and says to upgrade', () => {
  expect(() => parseBackupManifest({ version: 3 }, buildStubManifestDeps())).toThrow(
    'the backup has version 3, and this impd reads up to version 2: upgrade this host',
  );
});

test.each([
  { form: 'no object', stored: null },
  { form: 'no version', stored: {} },
  { form: 'version 2 with no list of imps', stored: { version: 2 } },
  { form: 'version 1 with no list of imps', stored: { version: 1 } },
])('it refuses a manifest with $form', (row) => {
  expect(() => parseBackupManifest(row.stored, buildStubManifestDeps())).toThrow(
    "the backup's manifest is not valid",
  );
});

test.each(['../impd.sqlite', '/etc/impd.sqlite', 'a/../../impd.sqlite', './impd.sqlite', ''])(
  'it refuses a manifest with the path "%s"',
  (path) => {
    expect(() =>
      parseBackupManifest(
        {
          version: 2,
          imps: [],
          excluded: [],
          skipped: [],
          hostParts: {},
          database: { path, sizeBytes: 1 },
        },
        buildStubManifestDeps(),
      ),
    ).toThrow("the backup's manifest is not valid: database.path");
  },
);

test.each(['../imp-1', 'imp-1/disk', '..', '.', ''])(
  'it refuses an imp with the ID "%s", which names no folder of its own',
  (id) => {
    expect(() =>
      parseBackupManifest(
        {
          version: 2,
          imps: [buildMockSavedImp({ id })],
          excluded: [],
          skipped: [],
          hostParts: {},
          database: null,
        },
        buildStubManifestDeps(),
      ),
    ).toThrow("the backup's manifest is not valid: imps.0.id");
  },
);

test('it refuses a manifest with a part of the host that this impd does not know, and says to upgrade', () => {
  expect(() =>
    parseBackupManifest(
      {
        version: 2,
        imps: [],
        excluded: [],
        skipped: [],
        hostParts: { shares: { value: [], files: [] } },
        database: null,
      },
      buildStubManifestDeps(),
    ),
  ).toThrow("the backup has parts that this impd can't read (shares): upgrade this host");
});

test('it refuses an imp whose copy this impd cannot read, and says to upgrade', () => {
  expect(() =>
    parseBackupManifest(
      {
        version: 2,
        imps: [buildMockSavedImp({ id: 'imp-1', copy: { version: 2 } })],
        excluded: [],
        skipped: [],
        hostParts: {},
        database: null,
      },
      buildStubManifestDeps(),
    ),
  ).toThrow(/^imp imp-1 of the backup can't be read, .*: upgrade this host$/v);
});

test.each([
  { form: 'a name in capitals', name: 'Web', project: null },
  { form: 'a project in capitals', name: 'web', project: 'Shop' },
  { form: 'a name of two characters in a project', name: 'pr', project: 'shop' },
])('it refuses an imp with $form', (row) => {
  const definition = buildMockDefinition({ name: row.name, project: row.project });

  expect(() =>
    parseBackupManifest(
      {
        version: 2,
        imps: [buildMockSavedImp({ copy: exportImp('kept', definition, {}).toJson() })],
        excluded: [],
        skipped: [],
        hostParts: {},
        database: null,
      },
      buildStubManifestDeps(),
    ),
  ).toThrow("the backup's manifest is not valid: imp");
});

test('it refuses an imp that names a checkpoint with no disk', () => {
  const copy = exportImp('kept', buildMockDefinition(), {
    checkpoints: { pins: 0, list: [{ files: 'cp-1', label: null }] },
  });

  expect(() =>
    parseBackupManifest(
      {
        version: 2,
        imps: [buildMockSavedImp({ id: 'imp-1', copy: copy.toJson() })],
        excluded: [],
        skipped: [],
        hostParts: {},
        database: null,
      },
      buildStubManifestDeps(),
    ),
  ).toThrow('imp imp-1 names other checkpoints than those with a disk');
});

test('it refuses a part of the host that the part itself cannot read, and says to upgrade', () => {
  expect(() =>
    parseBackupManifest(
      {
        version: 2,
        imps: [],
        excluded: [],
        skipped: [],
        hostParts: { images: { value: { form: 'newer' }, files: [] } },
        database: null,
      },
      buildStubManifestDeps(),
    ),
  ).toThrow(/^the part images of the backup can't be read, .*: upgrade this host$/v);
});

test('it reads a manifest of version 1 in the form of version 2', () => {
  const manifest = parseBackupManifest(
    {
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
          identityResetPending: true,
          dir: 'imps/imp-1',
          disk: 'imps/imp-1/disk.ext4',
          diskBytes: 4096,
          checkpoints: [
            {
              id: 'cp-1',
              label: 'seed',
              createdAt: '2026-10-01T00:00:00.000Z',
              disk: 'imps/imp-1/checkpoints/cp-1.ext4',
              diskBytes: 2048,
              usedBytes: 512,
            },
          ],
        },
      ],
      excluded: [{ name: 'scratch', reason: 'off' }],
      images: [
        {
          name: 'base',
          ref: 'base:latest',
          digest: 'sha256:base',
          sizeBytes: 6,
          dir: 'images/base',
        },
      ],
      database: { file: 'database/impd.sqlite', sizeBytes: 9 },
    },
    buildStubManifestDeps(),
  );

  const createdAtMs = Date.parse('2026-10-01T00:00:00.000Z');

  expect(manifest).toMatchObject({
    imps: [
      {
        id: 'imp-1',
        name: 'dev',
        project: null,
        image: { kind: 'saved', image: { name: 'base', digest: 'sha256:base' } },
        disk: {
          id: 'imp-1',
          path: 'imps/imp-1/disk.ext4',
          origin: 'imp-1',
          wasPending: true,
          diskBytes: 4096,
          usedBytes: null,
          createdAtMs,
        },
        checkpoints: [
          {
            label: 'seed',
            disk: {
              id: 'cp-1',
              path: 'imps/imp-1/checkpoints/cp-1.ext4',
              origin: null,
              wasPending: true,
              diskBytes: 2048,
              usedBytes: 512,
              createdAtMs,
            },
          },
        ],
      },
    ],
    images: { images: [{ filesID: 'sha256:base', name: 'base', digest: 'sha256:base' }] },
    imageFiles: [{ id: 'sha256:base', path: 'images/base/rootfs.ext4', diskBytes: 6 }],
    partValues: {},
    excluded: [{ id: null, project: null, name: 'scratch' }],
    skipped: [],
    legacyDatabase: { path: 'database/impd.sqlite', sizeBytes: 9 },
  });
});

test.each([
  {
    form: 'that the backup holds no copy of, by a name made from its digest',
    fields: { imageDigest: 'sha256:0123456789abcdef' },
    image: { kind: 'missing' },
    imageName: 'image-01234567',
  },
  {
    form: 'that its host held no copy of, by the name it had',
    fields: { imageDigest: 'sha256:0123456789abcdef', absentImageName: 'gone' },
    image: { kind: 'absent' },
    imageName: 'gone',
  },
])('it reads from version 1 an imp with an image $form', (row) => {
  const manifest = parseBackupManifest(
    {
      version: 1,
      runId: 'run-1',
      createdAt: '2026-10-01T00:00:00.000Z',
      imps: [
        {
          id: 'imp-1',
          name: 'dev',
          vcpus: 1,
          memoryMib: 512,
          httpPort: 8080,
          state: 'stopped',
          synced: true,
          dir: 'imps/imp-1',
          disk: 'imps/imp-1/disk.ext4',
          checkpoints: [],
          ...row.fields,
        },
      ],
      images: [],
    },
    buildStubManifestDeps(),
  );

  expect(manifest.imps).toMatchObject([
    { image: row.image, copy: { definition: { imageName: row.imageName } } },
  ]);
});
