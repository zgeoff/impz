import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { collectLeaseFixtures } from './collect-lease-fixtures';

test('it finds hand-owned procedure and table fixtures even in optional or indexed calls', () => {
  const source = `
    import { seedLeases } from '../features/leases/test-utils/seed-leases';
    await ctx.client?.leases['acquire']({ name: 'orchard' });
    await client['imps'].hold({ name: 'orchard', seconds: 60 });
    await sql\`select * from imp_leases\`.execute(db);
  `;

  expect(collectLeaseFixtures('fixture.test.ts', source)).toStrictEqual([
    '../features/leases/test-utils/seed-leases',
    'imp_leases',
    'imps.hold',
    'leases.acquire',
  ]);
});

test.each([
  ['a template', 'const query = sql`SELECT * FROM IMP_LEASES`;'],
  ['a string', 'const query = "select * from Imp_Leases";'],
])('it finds a case-insensitive SQL table fixture in %s', (_kind, source) => {
  expect(collectLeaseFixtures('fixture.test.ts', source)).toStrictEqual(['imp_leases']);
});

test('it finds an old move-header lease fixture', () => {
  const source = 'const imp = { leases: [{ principal: "root", "remainingMs": 60_000 }] };';

  expect(collectLeaseFixtures('fixture.test.ts', source)).toStrictEqual(['legacy lease fixture']);
});

test('it permits only the old lease shape in the test of the move header that declares it', () => {
  const file = 'features/moves/move-header.test.ts';
  const shape = 'const imp = { leases: [{ principal: "root", remainingMs: 60_000 }] };';
  const query = 'await sql`select * from imp_leases`.execute(db);';

  expect({
    shape: collectLeaseFixtures(file, shape),
    fixture: collectLeaseFixtures(file, shape + query),
    otherMove: collectLeaseFixtures('features/moves/parse-set-header.test.ts', shape),
  }).toStrictEqual({ shape: [], fixture: ['imp_leases'], otherMove: ['legacy lease fixture'] });
});

test('it finds a dependency on the live lease copy policy', () => {
  const source = 'const part = leasesCopyPart.pick("twin", countLiveCopyLeases(db, imp.id));';

  expect(collectLeaseFixtures('export-twin.ts', source)).toStrictEqual([
    'countLiveCopyLeases',
    'leasesCopyPart',
  ]);
});

test('it permits shared network lease and catalog fixtures', () => {
  const source = `
    await ctx.imps.guestNetwork.releaseSlot(lease);
    expect(drain.leases).toHaveLength(1);
    const legacyCopyParts = { leases: 0 };
    await catalog.add('orchard', 'harvest');
  `;

  expect(collectLeaseFixtures('fixture.test.ts', source)).toStrictEqual([]);
});

test.each(['impd/create-impd.test.ts', 'impd/create-parts.test.ts'])(
  'it permits only the empty legacy table cleanup in %s',
  (file) => {
    const cleanup = 'await dropEmptyLegacyTable(db, "imp_leases");';
    const query = 'await db.selectFrom("imp_leases").selectAll().execute();';

    expect({
      cleanup: collectLeaseFixtures(file, cleanup),
      fixture: collectLeaseFixtures(file, cleanup + query),
      otherFile: collectLeaseFixtures('fixture.test.ts', cleanup),
    }).toStrictEqual({ cleanup: [], fixture: ['imp_leases'], otherFile: ['imp_leases'] });
  },
);

test.each(
  (() => {
    const root = join(import.meta.dir, '../../services/daemon/src');
    const files = [...new Bun.Glob('**/*.ts').scanSync(root)].toSorted();

    const shared = files.filter(
      (file) =>
        (file.endsWith('.test.ts') ||
          file.includes('test-utils/') ||
          file.startsWith('core/definition/')) &&
        !file.startsWith('features/leases/') &&
        !file.startsWith('platform/db/migrations/'),
    );

    // Parsing the whole tree in one test can exceed rig's per-test memory limit on a shared worker.
    return [
      ...Map.groupBy(shared, (file) => {
        const slash = file.indexOf('/');

        return slash === -1 ? 'daemon root' : file.slice(0, slash);
      }),
    ];
  })(),
)('it keeps Leases fixtures and copy policy out of shared %s sources', (_directory, files) => {
  const root = join(import.meta.dir, '../../services/daemon/src');

  const violations = files.flatMap((file) => {
    const source = readFileSync(join(root, file), 'utf8');

    return collectLeaseFixtures(file, source).map((fixture) => `${file}: ${fixture}`);
  });

  expect(violations).toStrictEqual([]);
});
