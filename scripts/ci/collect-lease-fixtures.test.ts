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

test('it permits shared network lease and catalog fixtures', () => {
  const source = `
    await ctx.imps.guestNetwork.releaseSlot(lease);
    expect(drain.leases).toHaveLength(1);
    await catalog.add('orchard', 'harvest');
  `;

  expect(collectLeaseFixtures('fixture.test.ts', source)).toStrictEqual([]);
});

test('it keeps hand-owned Leases fixtures out of shared daemon tests', () => {
  const root = join(import.meta.dir, '../../services/daemon/src');
  const files = [...new Bun.Glob('**/*.ts').scanSync(root)].toSorted();

  const violations = files.flatMap((file) => {
    if (
      !(file.endsWith('.test.ts') || file.includes('test-utils/')) ||
      file.startsWith('features/leases/') ||
      file.startsWith('platform/db/migrations/')
    ) {
      return [];
    }

    const source = readFileSync(join(root, file), 'utf8');

    return collectLeaseFixtures(file, source)
      .filter((fixture) => file !== 'impd/create-parts.test.ts' || fixture !== 'imp_leases')
      .map((fixture) => `${file}: ${fixture}`);
  });

  expect(violations).toStrictEqual([]);
});
