import { expect, expectTypeOf, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { buildMockDefinition } from '../../test-utils/imps/build-mock-definition';
import { buildCopyInput } from './build-copy-input';
import { exportImp } from './export-imp';
import type { ImpCopy } from './export-imp';
import { parseCopy } from './parse-copy';

test('it requires a copy made by the reader or exporter', () => {
  expectTypeOf<Omit<ImpCopy<'same'>, symbol>>().not.toExtend<ImpCopy<'same'>>();
});

test.each(['same', 'kept', 'twin'] as const)(
  'it reads every definition field of a %s copy and lists its files oldest first',
  (path) => {
    const definition = buildMockDefinition({ needsNewIdentity: true });

    const parts = {
      checkpoints: {
        list: [
          { files: 'stone', label: 'first' },
          { files: 'opal', label: null },
        ],
        pins: 2,
      },
    };

    const left = [{ what: 'exposure', why: 'Private copy.' }];
    const json = exportImp(path, definition, parts, left).toJson();
    const copy = parseCopy(path, { json });

    invariant(!('kind' in copy));

    const actual: unknown = { json: copy.toJson(), files: copy.files };

    expect(actual).toStrictEqual({
      json: { version: 1, path, definition, parts, left },
      files: ['stone', 'opal'],
    });
  },
);

test.each([
  { title: 'newer version', change: { version: 2 } },
  { title: 'another path', change: { path: 'twin' } },
  { title: 'unknown field', change: { later: true } },
  { title: 'unreadable checkpoint', change: { parts: { checkpoints: { list: [{}], pins: 0 } } } },
])('it refuses a copy with $title', (row) => {
  const json = {
    version: 1,
    path: 'same',
    definition: buildMockDefinition(),
    parts: {},
    left: [],
    ...row.change,
  };

  expect(parseCopy('same', { json })).toMatchObject({ code: 'UNREADABLE_COPY' });
});

test('it refuses an unknown definition field', () => {
  const definition = { ...buildMockDefinition(), later: true };
  const json = { version: 1, path: 'same', definition, parts: {}, left: [] };

  expect(parseCopy('same', { json })).toMatchObject({ code: 'UNREADABLE_COPY' });
});

test('it appends unavailable parts to the omissions already in a copy', () => {
  const definition = buildMockDefinition();
  const left = [{ what: 'exposure', why: 'Private copy.' }];

  const json = {
    version: 1,
    path: 'same',
    definition,
    parts: {
      orchard: { fruit: 3 },
      checkpoints: { list: [{ files: 'quartz', label: 'seed' }], pins: 0 },
    },
    left,
  };

  const copy = parseCopy('same', { json });

  invariant(!('kind' in copy));

  const actual: unknown = copy.toJson();

  expect(actual).toStrictEqual({
    ...json,
    parts: { checkpoints: { list: [{ files: 'quartz', label: 'seed' }], pins: 0 } },
    left: [...left, { what: 'orchard', why: 'This host does not have this part.' }],
  });
});

test('it reports the leases named in an older move header without carrying them', () => {
  const copy = parseCopy('same', {
    header: {
      version: 1,
      imp: {
        ...buildMockDefinition(),
        grants: [],
        filteredGrants: [],
        scopedGrants: [],
        isIdentityResetPending: false,
        isDiskGrowPending: false,
        cpu: { limit: null, weight: 100 },
        coldBoots: [],
        egress: { mode: 'open', allow: [] },
        leases: [{ label: 'build' }],
      },
      image: { name: 'ubuntu', digest: `sha256:${'b'.repeat(64)}` },
      checkpoints: [],
    },
  });

  invariant(!('kind' in copy));

  expect({ leases: copy.parts.leases, left: copy.left }).toStrictEqual({
    leases: 0,
    left: [{ what: 'leases', why: '1 lease(s) stay on their host.' }],
  });
});

test('it takes only a twin’s supplied fields and keeps pending disk growth', () => {
  const definition = buildMockDefinition();
  const copy = exportImp('twin', definition, {});
  const given = { name: 'pebble', project: 'coast', owner: null, labels: {} };
  const input = buildCopyInput({ path: 'twin', copy, given });

  expect(input).toStrictEqual({
    ...given,
    imageDigest: definition.imageDigest,
    vcpus: 3,
    memoryMib: 768,
    maxMemoryMib: 3072,
    cpuLimit: 1.5,
    cpuWeight: 212,
    httpPort: 6543,
    servicePorts: { web: 8259 },
    isBackedUp: false,
    isIdentityResetPending: true,
    isDiskGrowPending: true,
  });
});

test('it refuses an unknown restriction in a filtered grant', () => {
  const filter = { methods: ['GET'], branches: ['release'] };
  const grants = { grants: [], filteredGrants: [{ secret: 'store', filter }], scopedGrants: [] };

  const json = {
    version: 1,
    path: 'same',
    definition: buildMockDefinition(),
    parts: { grants },
    left: [],
  };

  expect(parseCopy('same', { json })).toMatchObject({ code: 'UNREADABLE_COPY' });
});

test.each([
  {
    title: 'a scoped grant filter',
    filter: { methods: ['GET'], branches: ['release'] },
    pin: { name: 'seed', id: 42 },
  },
  {
    title: 'a repository pin',
    filter: { methods: ['GET'] },
    pin: { name: 'seed', id: 42, branches: ['release'] },
  },
])('it refuses an unknown restriction in $title', (row) => {
  const scoped = {
    secret: 'store',
    filter: row.filter,
    clientId: 'app',
    scope: { kind: 'github-app', owner: 'acme', repositories: ['seed'] },
    permissions: null,
    repoPins: [row.pin],
  };

  const grants = { grants: [], filteredGrants: [], scopedGrants: [scoped] };

  const json = {
    version: 1,
    path: 'same',
    definition: buildMockDefinition(),
    parts: { grants },
    left: [],
  };

  expect(parseCopy('same', { json })).toMatchObject({ code: 'UNREADABLE_COPY' });
});

test('it keeps the method restriction and repository pin of a scoped grant', () => {
  const filter = { methods: ['GET'] };

  const scoped = {
    secret: 'store',
    filter,
    clientId: 'app',
    scope: { kind: 'github-app', owner: 'acme', repositories: ['seed'] },
    permissions: null,
    repoPins: [{ name: 'seed', id: 42 }],
  };

  const grants = {
    grants: [],
    filteredGrants: [{ secret: 'registry', filter }],
    scopedGrants: [scoped],
  };

  const json = {
    version: 1,
    path: 'same',
    definition: buildMockDefinition(),
    parts: { grants },
    left: [],
  };

  const copy = parseCopy('same', { json });

  invariant(!('kind' in copy));

  const actual: unknown = copy.toJson();

  expect(actual).toStrictEqual(json);
});

test('it reports an unavailable part called __proto__', () => {
  const parts = Object.fromEntries([['__proto__', 7]]);
  const json = { version: 1, path: 'same', definition: buildMockDefinition(), parts, left: [] };
  const copy = parseCopy('same', { json });

  invariant(!('kind' in copy));

  expect(copy.left).toStrictEqual([
    { what: '__proto__', why: 'This host does not have this part.' },
  ]);
});

test('it refuses a label that a record parser would discard', () => {
  const labels = Object.fromEntries([['__proto__', 'west']]);

  const json = {
    version: 1,
    path: 'same',
    definition: buildMockDefinition({ labels }),
    parts: {},
    left: [],
  };

  expect(parseCopy('same', { json })).toMatchObject({ code: 'UNREADABLE_COPY' });
});
