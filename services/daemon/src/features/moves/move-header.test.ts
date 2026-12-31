import { expect, test } from 'bun:test';
import type { GrantScope } from '@impz/api';
import invariant from 'tiny-invariant';
import { MOVE_HEADER_ANNOTATION, MoveHeaderSchema } from './move-header';
import { parseSetHeader } from './parse-set-header';

test('it fills the defaults of a cold header from a source before boots, warm moves, grant filters, grant scopes or received digests', () => {
  const result = MoveHeaderSchema.safeParse({
    version: 1,
    imp: {
      id: '0199a000-0000-7000-8000-000000000001',
      name: 'dev',
      vcpus: 1,
      memoryMib: 256,
      httpPort: 8080,
      diskBytes: 1024,
      cpu: { limit: null, weight: 100 },
      egress: { mode: 'open', allow: [] },
      grants: [],
      isIdentityResetPending: false,
    },
    image: {
      name: 'ubuntu',
      ref: 'ubuntu:latest',
      digest: 'sha256:ubuntu',
      sizeBytes: 6,
      source: 'oci',
      sourceImp: null,
      isIncluded: false,
    },
    checkpoints: [],
    streams: null,
  });

  expect(result.data).toStrictEqual({
    version: 1,
    imp: {
      id: '0199a000-0000-7000-8000-000000000001',
      name: 'dev',
      vcpus: 1,
      memoryMib: 256,
      httpPort: 8080,
      diskBytes: 1024,
      cpu: { limit: null, weight: 100 },
      egress: { mode: 'open', allow: [] },
      grants: [],
      filteredGrants: [],
      scopedGrants: [],
      grantsScoped: false,
      isIdentityResetPending: false,
      isDiskGrowPending: false,
      isBackedUp: true,
      coldBoots: [],
    },
    image: {
      name: 'ubuntu',
      ref: 'ubuntu:latest',
      digest: 'sha256:ubuntu',
      receivedDigest: null,
      sizeBytes: 6,
      source: 'oci',
      sourceImp: null,
      arch: 'x86_64',
      isIncluded: false,
    },
    checkpoints: [],
    streams: null,
    warm: null,
  });
});

test('it reads the cloned digest a header carries for its imp', () => {
  const result = MoveHeaderSchema.safeParse({
    version: 1,
    imp: {
      id: '0199a000-0000-7000-8000-000000000001',
      name: 'dev',
      clonedDigest: 'sha256:older',
      vcpus: 1,
      memoryMib: 256,
      httpPort: 8080,
      diskBytes: 1024,
      cpu: { limit: null, weight: 100 },
      egress: { mode: 'open', allow: [] },
      grants: [],
      isIdentityResetPending: false,
    },
    image: {
      name: 'ubuntu',
      ref: 'ubuntu:latest',
      digest: 'sha256:ubuntu',
      sizeBytes: 6,
      source: 'oci',
      sourceImp: null,
      isIncluded: false,
    },
    checkpoints: [],
    streams: null,
  });

  expect(result.data?.imp.clonedDigest).toBe('sha256:older');
});

test('it drops an imp field it does not know, as a header from a newer source holds', () => {
  const result = MoveHeaderSchema.safeParse({
    version: 1,
    imp: {
      id: '0199a000-0000-7000-8000-000000000001',
      name: 'dev',
      laterField: 'sha256:older',
      vcpus: 1,
      memoryMib: 256,
      httpPort: 8080,
      diskBytes: 1024,
      cpu: { limit: null, weight: 100 },
      egress: { mode: 'open', allow: [] },
      grants: [],
      isIdentityResetPending: false,
    },
    image: {
      name: 'ubuntu',
      ref: 'ubuntu:latest',
      digest: 'sha256:ubuntu',
      sizeBytes: 6,
      source: 'oci',
      sourceImp: null,
      isIncluded: false,
    },
    checkpoints: [],
    streams: null,
  });

  expect(result.success).toBeTrue();
  expect(result.data?.imp).not.toContainKey('laterField');
});

test.each<[string, Record<string, unknown>, GrantScope | null]>([
  [
    'its scope as it is',
    { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
    { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
  ],
  [
    'a scope with a key it does not know as null',
    { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'], later: true },
    null,
  ],
  ['a scope of a kind it does not know as null', { kind: 'gitlab', projects: ['widgets'] }, null],
])('it reads a scoped grant with a field it does not know, and %s', (_case, scope, expected) => {
  const result = MoveHeaderSchema.safeParse({
    version: 1,
    imp: {
      id: '0199a000-0000-7000-8000-000000000001',
      name: 'dev',
      vcpus: 1,
      memoryMib: 256,
      httpPort: 8080,
      diskBytes: 1024,
      cpu: { limit: null, weight: 100 },
      egress: { mode: 'open', allow: [] },
      grants: [],
      scopedGrants: [
        {
          secret: 'app',
          filter: null,
          scope,
          clientId: 'Iv1.fake',
          permissions: { contents: 'read' },
          laterField: 1,
        },
      ],
      isIdentityResetPending: false,
    },
    image: {
      name: 'ubuntu',
      ref: 'ubuntu:latest',
      digest: 'sha256:ubuntu',
      sizeBytes: 6,
      source: 'oci',
      sourceImp: null,
      isIncluded: false,
    },
    checkpoints: [],
    streams: null,
  });

  expect(result.data?.imp.scopedGrants).toStrictEqual([
    {
      secret: 'app',
      filter: null,
      scope: expected,
      clientId: 'Iv1.fake',
      permissions: { contents: 'read' },
      repoPins: null,
    },
  ]);
});

test('it reads a filter with a limit it does not know as null, and keeps the filter beside it', () => {
  const result = MoveHeaderSchema.safeParse({
    version: 1,
    imp: {
      id: '0199a000-0000-7000-8000-000000000001',
      name: 'dev',
      vcpus: 1,
      memoryMib: 256,
      httpPort: 8080,
      diskBytes: 1024,
      cpu: { limit: null, weight: 100 },
      egress: { mode: 'open', allow: [] },
      grants: [],
      filteredGrants: [
        { secret: 'gh', filter: { methods: ['GET'], hours: ['09-17'] } },
        { secret: 'npm', filter: { methods: ['GET'] } },
      ],
      isIdentityResetPending: false,
    },
    image: {
      name: 'ubuntu',
      ref: 'ubuntu:latest',
      digest: 'sha256:ubuntu',
      sizeBytes: 6,
      source: 'oci',
      sourceImp: null,
      isIncluded: false,
    },
    checkpoints: [],
    streams: null,
  });

  expect(result.data?.imp.filteredGrants).toStrictEqual([
    { secret: 'gh', filter: null },
    { secret: 'npm', filter: { methods: ['GET'] } },
  ]);
});

test('it reads the dates of a ZFS warm header with boots and checkpoints', () => {
  const result = MoveHeaderSchema.safeParse({
    version: 1,
    imp: {
      id: '0199a000-0000-7000-8000-000000000001',
      name: 'dev',
      vcpus: 2,
      memoryMib: 512,
      maxMemoryMib: 2048,
      httpPort: 8080,
      diskBytes: 4096,
      cpu: { limit: 1.5, weight: 200 },
      egress: { mode: 'box', allow: ['github.com'] },
      grants: ['gh-token'],
      filteredGrants: [{ secret: 'model', filter: { methods: ['POST'], paths: ['/v1/messages'] } }],
      grantsScoped: true,
      isIdentityResetPending: true,
      isDiskGrowPending: true,
      isBackedUp: false,
      coldBoots: [
        {
          bootId: '00000000-0000-4000-8000-000000000001',
          cause: 'start',
          at: '2026-10-03T00:00:00.000Z',
        },
      ],
    },
    image: {
      name: 'dev-tpl',
      ref: 'dev-tpl',
      digest: 'sha256:tpl',
      receivedDigest: 'sha256:tpl-received',
      sizeBytes: 6,
      source: 'imp',
      sourceImp: 'base',
      arch: 'arm64',
      isIncluded: true,
    },
    checkpoints: [{ label: 'before', createdAt: '2026-10-02T00:00:00.000Z', diskBytes: 2048 }],
    streams: [
      { checkpoint: 0, dataset: 0, base: null },
      { checkpoint: null, dataset: 0, base: 0 },
    ],
    warm: {
      move: {
        slot: 3,
        egressMode: 'box',
        snapshot: {
          firecrackerVersion: 'v1.17.0',
          snapshotVersion: 'v12.0.0',
          hostKernel: '6.8.0',
          cpuModel: 'AMD EPYC 9454P',
          cpuFlags: 'flags-sha',
          ipv6Prefix: null,
        },
        host: {
          dataDir: '/var/lib/imp',
          storage: 'zfs',
          subnet: '10.66.0.0/16',
          brokerPort: 7081,
          dns: ['1.1.1.1'],
        },
      },
      meta: {
        firecrackerVersion: 'v1.17.0',
        snapshotVersion: 'v12.0.0',
        hostKernel: '6.8.0',
        guestKernel: 'a'.repeat(64),
        systemDrive: 'b'.repeat(64),
        createdAt: 1_790_000_000_000,
        memoryMib: 512,
        ramMib: 512,
      },
      vm: null,
      isDriveIncluded: true,
      link: {
        ip: '10.0.0.2/30',
        gateway: '10.0.0.1',
        mac: '06:00:0a:00:00:02',
        gatewayMac: '06:00:0a:00:00:01',
        ip6: null,
        gateway6: null,
      },
      answers: [{ names: ['github.com'], address: '140.82.112.3', ttlS: 60 }],
    },
  });

  expect(result.data).toStrictEqual({
    version: 1,
    imp: {
      id: '0199a000-0000-7000-8000-000000000001',
      name: 'dev',
      vcpus: 2,
      memoryMib: 512,
      maxMemoryMib: 2048,
      httpPort: 8080,
      diskBytes: 4096,
      cpu: { limit: 1.5, weight: 200 },
      egress: { mode: 'box', allow: ['github.com'] },
      grants: ['gh-token'],
      filteredGrants: [{ secret: 'model', filter: { methods: ['POST'], paths: ['/v1/messages'] } }],
      scopedGrants: [],
      grantsScoped: true,
      isIdentityResetPending: true,
      isDiskGrowPending: true,
      isBackedUp: false,
      coldBoots: [
        {
          bootId: '00000000-0000-4000-8000-000000000001',
          cause: 'start',
          at: '2026-10-03T00:00:00.000Z',
        },
      ],
    },
    image: {
      name: 'dev-tpl',
      ref: 'dev-tpl',
      digest: 'sha256:tpl',
      receivedDigest: 'sha256:tpl-received',
      sizeBytes: 6,
      source: 'imp',
      sourceImp: 'base',
      arch: 'arm64',
      isIncluded: true,
    },
    checkpoints: [
      { label: 'before', createdAt: new Date('2026-10-02T00:00:00.000Z'), diskBytes: 2048 },
    ],
    streams: [
      { checkpoint: 0, dataset: 0, base: null },
      { checkpoint: null, dataset: 0, base: 0 },
    ],
    warm: {
      move: {
        slot: 3,
        egressMode: 'box',
        snapshot: {
          firecrackerVersion: 'v1.17.0',
          snapshotVersion: 'v12.0.0',
          hostKernel: '6.8.0',
          cpuModel: 'AMD EPYC 9454P',
          cpuFlags: 'flags-sha',
          ipv6Prefix: null,
        },
        host: {
          dataDir: '/var/lib/imp',
          storage: 'zfs',
          subnet: '10.66.0.0/16',
          brokerPort: 7081,
          dns: ['1.1.1.1'],
        },
      },
      meta: {
        firecrackerVersion: 'v1.17.0',
        snapshotVersion: 'v12.0.0',
        hostKernel: '6.8.0',
        guestKernel: 'a'.repeat(64),
        systemDrive: 'b'.repeat(64),
        createdAt: 1_790_000_000_000,
        memoryMib: 512,
        ramMib: 512,
      },
      vm: null,
      isDriveIncluded: true,
      link: {
        ip: '10.0.0.2/30',
        gateway: '10.0.0.1',
        mac: '06:00:0a:00:00:02',
        gatewayMac: '06:00:0a:00:00:01',
        ip6: null,
        gateway6: null,
      },
      answers: [{ names: ['github.com'], address: '140.82.112.3', ttlS: 60 }],
    },
  });
});

test('it accepts the version 2 of a header that carries a fixed link', () => {
  const result = MoveHeaderSchema.safeParse({
    version: 2,
    imp: {
      id: '0199a000-0000-7000-8000-000000000001',
      name: 'dev',
      vcpus: 1,
      memoryMib: 256,
      httpPort: 8080,
      diskBytes: 1024,
      cpu: { limit: null, weight: 100 },
      egress: { mode: 'open', allow: [] },
      grants: [],
      isIdentityResetPending: false,
    },
    image: {
      name: 'ubuntu',
      ref: 'ubuntu:latest',
      digest: 'sha256:ubuntu',
      sizeBytes: 6,
      source: 'oci',
      sourceImp: null,
      isIncluded: false,
    },
    checkpoints: [],
    streams: null,
  });

  expect(result.data?.version).toBe(2);
});

test.each([
  ['a version other than 1 or 2', { version: 3 }, ['version'], 'invalid_value'],
  [
    'a stream with a negative dataset',
    { streams: [{ checkpoint: null, dataset: -1, base: null }] },
    ['streams', 0, 'dataset'],
    'too_small',
  ],
  [
    'a checkpoint with no bytes',
    { checkpoints: [{ label: null, createdAt: '2026-10-02T00:00:00.000Z', diskBytes: 0 }] },
    ['checkpoints', 0, 'diskBytes'],
    'too_small',
  ],
  [
    'a checkpoint with no date',
    { checkpoints: [{ label: null, createdAt: 'never', diskBytes: 1024 }] },
    ['checkpoints', 0, 'createdAt'],
    'invalid_type',
  ],
])('it rejects a header with %s', (_change, fields, path, code) => {
  const result = MoveHeaderSchema.safeParse({
    version: 1,
    imp: {
      id: '0199a000-0000-7000-8000-000000000001',
      name: 'dev',
      vcpus: 1,
      memoryMib: 256,
      httpPort: 8080,
      diskBytes: 1024,
      cpu: { limit: null, weight: 100 },
      egress: { mode: 'open', allow: [] },
      grants: [],
      isIdentityResetPending: false,
    },
    image: {
      name: 'ubuntu',
      ref: 'ubuntu:latest',
      digest: 'sha256:ubuntu',
      sizeBytes: 6,
      source: 'oci',
      sourceImp: null,
      isIncluded: false,
    },
    checkpoints: [],
    streams: null,
    ...fields,
  });

  expect(result.error?.issues).toPartiallyContain({ path, code });
});

test.each([
  ['an id that is not a UUID', { id: '../x' }, ['imp', 'id'], 'invalid_format'],
  ['no vCPUs', { vcpus: 0 }, ['imp', 'vcpus'], 'too_small'],
  [
    'five cold boots',
    {
      coldBoots: Array.from({ length: 5 }, () => ({
        bootId: '00000000-0000-4000-8000-000000000001',
        cause: 'start',
        at: '2026-10-03T00:00:00.000Z',
      })),
    },
    ['imp', 'coldBoots'],
    'too_big',
  ],
  [
    'a cold boot whose id is not a UUID',
    { coldBoots: [{ bootId: '../x', cause: 'start', at: '2026-10-03T00:00:00.000Z' }] },
    ['imp', 'coldBoots', 0, 'bootId'],
    'invalid_format',
  ],
  [
    'a cold boot with an unknown cause',
    {
      coldBoots: [
        {
          bootId: '00000000-0000-4000-8000-000000000001',
          cause: 'magic',
          at: '2026-10-03T00:00:00.000Z',
        },
      ],
    },
    ['imp', 'coldBoots', 0, 'cause'],
    'invalid_value',
  ],
])('it rejects an imp with %s', (_change, fields, path, code) => {
  const result = MoveHeaderSchema.safeParse({
    version: 1,
    imp: {
      id: '0199a000-0000-7000-8000-000000000001',
      name: 'dev',
      vcpus: 1,
      memoryMib: 256,
      httpPort: 8080,
      diskBytes: 1024,
      cpu: { limit: null, weight: 100 },
      egress: { mode: 'open', allow: [] },
      grants: [],
      isIdentityResetPending: false,
      ...fields,
    },
    image: {
      name: 'ubuntu',
      ref: 'ubuntu:latest',
      digest: 'sha256:ubuntu',
      sizeBytes: 6,
      source: 'oci',
      sourceImp: null,
      isIncluded: false,
    },
    checkpoints: [],
    streams: null,
  });

  expect(result.error?.issues).toPartiallyContain({ path, code });
});

test.each([
  ['a negative size', { sizeBytes: -1 }, 'sizeBytes', 'too_small'],
  ['an unknown source', { source: 'tarball' }, 'source', 'invalid_value'],
])('it rejects an image with %s', (_change, fields, field, code) => {
  const result = MoveHeaderSchema.safeParse({
    version: 1,
    imp: {
      id: '0199a000-0000-7000-8000-000000000001',
      name: 'dev',
      vcpus: 1,
      memoryMib: 256,
      httpPort: 8080,
      diskBytes: 1024,
      cpu: { limit: null, weight: 100 },
      egress: { mode: 'open', allow: [] },
      grants: [],
      isIdentityResetPending: false,
    },
    image: {
      name: 'ubuntu',
      ref: 'ubuntu:latest',
      digest: 'sha256:ubuntu',
      sizeBytes: 6,
      source: 'oci',
      sourceImp: null,
      isIncluded: false,
      ...fields,
    },
    checkpoints: [],
    streams: null,
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['image', field], code });
});

test.each([
  [
    'a system drive that is not a sha256',
    {
      meta: {
        firecrackerVersion: 'v1.17.0',
        snapshotVersion: 'v12.0.0',
        hostKernel: '6.8.0',
        guestKernel: 'a'.repeat(64),
        systemDrive: 'drive.ext4',
        createdAt: 1_790_000_000_000,
        memoryMib: 512,
        ramMib: 512,
      },
    },
    ['warm', 'meta', 'systemDrive'],
    'invalid_format',
  ],
  [
    'a negative slot',
    {
      move: {
        slot: -1,
        egressMode: 'box',
        snapshot: {
          firecrackerVersion: 'v1.17.0',
          snapshotVersion: 'v12.0.0',
          hostKernel: '6.8.0',
          cpuModel: 'AMD EPYC 9454P',
          cpuFlags: 'flags-sha',
          ipv6Prefix: null,
        },
        host: {
          dataDir: '/var/lib/imp',
          storage: 'xfs',
          subnet: '10.66.0.0/16',
          brokerPort: 7081,
          dns: ['1.1.1.1'],
        },
      },
    },
    ['warm', 'move', 'slot'],
    'too_small',
  ],
  [
    'an answer with no time to live',
    { answers: [{ names: ['github.com'], address: '140.82.112.3', ttlS: 0 }] },
    ['warm', 'answers', 0, 'ttlS'],
    'too_small',
  ],
  [
    'an answer whose address is an nft script',
    { answers: [{ names: ['github.com'], address: '1.1.1.1 } ; flush ruleset', ttlS: 60 }] },
    ['warm', 'answers', 0, 'address'],
    'invalid_union',
  ],
])('it rejects a warm move with %s', (_change, fields, path, code) => {
  const result = MoveHeaderSchema.safeParse({
    version: 1,
    imp: {
      id: '0199a000-0000-7000-8000-000000000001',
      name: 'dev',
      vcpus: 1,
      memoryMib: 256,
      httpPort: 8080,
      diskBytes: 1024,
      cpu: { limit: null, weight: 100 },
      egress: { mode: 'box', allow: [] },
      grants: [],
      isIdentityResetPending: false,
    },
    image: {
      name: 'ubuntu',
      ref: 'ubuntu:latest',
      digest: 'sha256:ubuntu',
      sizeBytes: 6,
      source: 'oci',
      sourceImp: null,
      isIncluded: false,
    },
    checkpoints: [],
    streams: null,
    warm: {
      move: {
        slot: 3,
        egressMode: 'box',
        snapshot: {
          firecrackerVersion: 'v1.17.0',
          snapshotVersion: 'v12.0.0',
          hostKernel: '6.8.0',
          cpuModel: 'AMD EPYC 9454P',
          cpuFlags: 'flags-sha',
          ipv6Prefix: null,
        },
        host: {
          dataDir: '/var/lib/imp',
          storage: 'xfs',
          subnet: '10.66.0.0/16',
          brokerPort: 7081,
          dns: ['1.1.1.1'],
        },
      },
      meta: {
        firecrackerVersion: 'v1.17.0',
        snapshotVersion: 'v12.0.0',
        hostKernel: '6.8.0',
        guestKernel: 'a'.repeat(64),
        systemDrive: 'b'.repeat(64),
        createdAt: 1_790_000_000_000,
        memoryMib: 512,
        ramMib: 512,
      },
      vm: null,
      isDriveIncluded: false,
      answers: [],
      ...fields,
    },
  });

  expect(result.error?.issues).toPartiallyContain({ path, code });
});

test.each([
  { form: 'an older header with no project', name: 'pr', project: undefined, read: undefined },
  { form: 'a header with a null project', name: 'pr', project: null, read: null },
  { form: 'a header with a project', name: 'pr-142', project: 'shop', read: 'shop' },
  { form: 'a doubled hyphen in a name with no project', name: 'pr--x', project: null, read: null },
])('it reads $form', (row) => {
  const result = MoveHeaderSchema.safeParse({
    version: 1,
    imp: {
      id: '0199a000-0000-7000-8000-000000000001',
      name: row.name,
      vcpus: 1,
      memoryMib: 256,
      httpPort: 8080,
      diskBytes: 1024,
      cpu: { limit: null, weight: 100 },
      egress: { mode: 'open', allow: [] },
      grants: [],
      isIdentityResetPending: false,
      ...(row.project !== undefined && { project: row.project }),
    },
    image: {
      name: 'ubuntu',
      ref: 'ubuntu:latest',
      digest: 'sha256:ubuntu',
      sizeBytes: 6,
      source: 'oci',
      sourceImp: null,
      isIncluded: false,
    },
    checkpoints: [],
    streams: null,
  });

  expect(result.data?.imp.project).toBe(row.read);
});

test.each([
  { form: 'a project with a capital', name: 'pr-142', project: 'Shop' },
  { form: 'a project of two characters', name: 'pr-142', project: 'sh' },
  { form: 'a project with a doubled hyphen', name: 'pr-142', project: 'sh--op' },
  { form: 'a name of two characters in a project', name: 'pr', project: 'shop' },
  { form: 'a name with a doubled hyphen in a project', name: 'pr--142', project: 'shop' },
  { form: 'a name of 32 characters', name: 'a'.repeat(32), project: 'shop' },
  { form: 'a name with a capital', name: 'Web', project: null },
])('it refuses $form', (row) => {
  const result = MoveHeaderSchema.safeParse({
    version: 1,
    imp: {
      id: '0199a000-0000-7000-8000-000000000001',
      name: row.name,
      project: row.project,
      vcpus: 1,
      memoryMib: 256,
      httpPort: 8080,
      diskBytes: 1024,
      cpu: { limit: null, weight: 100 },
      egress: { mode: 'open', allow: [] },
      grants: [],
      isIdentityResetPending: false,
    },
    image: {
      name: 'ubuntu',
      ref: 'ubuntu:latest',
      digest: 'sha256:ubuntu',
      sizeBytes: 6,
      source: 'oci',
      sourceImp: null,
      isIncluded: false,
    },
    checkpoints: [],
    streams: null,
  });

  expect(result.success).toBeFalse();
});

test.each([
  ['a one-character label', { label: 'Q', remainingMs: 0 }],
  ['a 64-character label', { label: 'w4.:-_Z1'.repeat(8), remainingMs: 1 }],
  ['a hold with no end', { label: 'hold', remainingMs: null }],
  ['a lease with the longest time left', { label: 'job', remainingMs: 3_153_600_000_000 }],
  ['a lease dated in milliseconds', { label: 'job', remainingMs: 60_000, createdAt: 0 }],
])('it reads %s from the header of a set', (_lease, fields) => {
  const lease = {
    principal: 'tailnet:n1',
    display: 'laptop',
    createdAt: '2026-10-03T00:00:00.000Z',
    ...fields,
  };

  const header = JSON.stringify({
    version: 1,
    imp: {
      id: '0199a000-0000-7000-8000-000000000001',
      name: 'dev',
      vcpus: 1,
      memoryMib: 256,
      httpPort: 8080,
      diskBytes: 1024,
      cpu: { limit: null, weight: 100 },
      egress: { mode: 'open', allow: [] },
      grants: [],
      isIdentityResetPending: false,
      leases: [lease],
    },
    image: {
      name: 'ubuntu',
      ref: 'ubuntu:latest',
      digest: 'sha256:ubuntu',
      sizeBytes: 6,
      source: 'oci',
      sourceImp: null,
      isIncluded: false,
    },
    checkpoints: [],
    streams: null,
  });

  const parsed = parseSetHeader({ [MOVE_HEADER_ANNOTATION]: header }, false);

  invariant('header' in parsed);

  expect(parsed.header.imp.leases).toStrictEqual([
    { ...lease, createdAt: new Date(lease.createdAt) },
  ]);
});

test('it rejects a legacy move header with 1025 leases', () => {
  const result = MoveHeaderSchema.safeParse({
    version: 1,
    imp: {
      id: '0199a000-0000-7000-8000-000000000001',
      name: 'dev',
      vcpus: 1,
      memoryMib: 256,
      httpPort: 8080,
      diskBytes: 1024,
      cpu: { limit: null, weight: 100 },
      egress: { mode: 'open', allow: [] },
      grants: [],
      isIdentityResetPending: false,
      leases: Array.from({ length: 1025 }, () => ({
        principal: 'tailnet:n1',
        label: 'job',
        display: 'laptop',
        remainingMs: 60_000,
        createdAt: '2026-10-03T00:00:00.000Z',
      })),
    },
    image: {
      name: 'ubuntu',
      ref: 'ubuntu:latest',
      digest: 'sha256:ubuntu',
      sizeBytes: 6,
      source: 'oci',
      sourceImp: null,
      isIncluded: false,
    },
    checkpoints: [],
    streams: null,
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['imp', 'leases'], code: 'too_big' });
});

test.each([
  ['a negative time left', { remainingMs: -1 }, 'remainingMs', 'too_small'],
  ['a fractional time left', { remainingMs: 1.5 }, 'remainingMs', 'invalid_type'],
  ['over a century left', { remainingMs: 3_153_600_000_001 }, 'remainingMs', 'too_big'],
  ['an empty label', { label: '' }, 'label', 'invalid_format'],
  ['a non-ASCII label', { label: 'café' }, 'label', 'invalid_format'],
  ['a label with a space', { label: 'a b' }, 'label', 'invalid_format'],
  ['a 65-character label', { label: 'x'.repeat(65) }, 'label', 'invalid_format'],
  ['an empty owner', { principal: '' }, 'principal', 'too_small'],
  ['a 257-character owner', { principal: 'x'.repeat(257) }, 'principal', 'too_big'],
  ['a 257-character display name', { display: 'x'.repeat(257) }, 'display', 'too_big'],
])('it rejects a lease with %s', (_change, fields, field, code) => {
  const result = MoveHeaderSchema.safeParse({
    version: 1,
    imp: {
      id: '0199a000-0000-7000-8000-000000000001',
      name: 'dev',
      vcpus: 1,
      memoryMib: 256,
      httpPort: 8080,
      diskBytes: 1024,
      cpu: { limit: null, weight: 100 },
      egress: { mode: 'open', allow: [] },
      grants: [],
      isIdentityResetPending: false,
      leases: [
        {
          principal: 'tailnet:n1',
          label: 'job',
          display: 'laptop',
          remainingMs: 60_000,
          createdAt: '2026-10-03T00:00:00.000Z',
          ...fields,
        },
      ],
    },
    image: {
      name: 'ubuntu',
      ref: 'ubuntu:latest',
      digest: 'sha256:ubuntu',
      sizeBytes: 6,
      source: 'oci',
      sourceImp: null,
      isIncluded: false,
    },
    checkpoints: [],
    streams: null,
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['imp', 'leases', 0, field], code });
});
