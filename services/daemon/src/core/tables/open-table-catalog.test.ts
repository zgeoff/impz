import { expect, test } from 'bun:test';
import { readTableLayout } from '../../platform/db/read-table-layout';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { openTableCatalog } from './open-table-catalog';
import { LEASE_COLUMNS } from './table-rows';

async function setupTest() {
  const ctx = await createTestDatabase();
  const catalog = await openTableCatalog(ctx.db, LEASE_COLUMNS, []);

  return { db: ctx.db, catalog };
}

test('it rejects a second owner of a table', async () => {
  const ctx = await setupTest();

  ctx.catalog.register('leases', {}, { imp_leases: 'stays' });

  expect(() => ctx.catalog.register('other', {}, { imp_leases: 'right' })).toThrow('already owned');
});

test('it rejects duplicate registrations even for different tables', async () => {
  const ctx = await setupTest();

  ctx.catalog.register('leases', {}, {});

  expect(() => ctx.catalog.register('leases', {}, { imp_leases: 'stays' })).toThrow(
    'already opened',
  );
});

test('it rejects a table assigned to both groups without claiming it', async () => {
  const ctx = await setupTest();

  expect(() =>
    ctx.catalog.register('leases', { imp_leases: 'outlives' }, { imp_leases: 'right' }),
  ).toThrow();

  expect(ctx.catalog.register('leases', {}, { imp_leases: 'stays' }).size).toBe(1);
});

test('it rejects ownership of a core table', async () => {
  const ctx = await setupTest();

  expect(() => ctx.catalog.register('leases', { imps: true }, {})).toThrow('already owned');
});

test('it refuses an existing owner before registering a feature', async () => {
  const ctx = await setupTest();

  await expect(openTableCatalog(ctx.db, LEASE_COLUMNS, ['imp_leases'])).rejects.toThrow(
    'already registered',
  );
});

test('it requires every table to have a known owner', async () => {
  const ctx = await setupTest();

  expect(() => {
    ctx.catalog.requireOwners(new Set());
  }).toThrow('No owner');
});

test('it rejects multiple fields mapped to one column', async () => {
  const ctx = await setupTest();

  const catalog = await openTableCatalog(
    ctx.db,
    { imp_leases: { ...LEASE_COLUMNS.imp_leases, alias: 'imp_id' } },
    [],
  );

  expect(() => catalog.register('leases', {}, { imp_leases: 'stays' })).toThrow('Invalid columns');
});

test('it refuses to scope a per-imp table without the impID mapping', async () => {
  const ctx = await setupTest();

  const { impID, ...rest } = LEASE_COLUMNS.imp_leases;

  const catalog = await openTableCatalog(ctx.db, { imp_leases: { ...rest, other: impID } }, []);

  expect(() => catalog.register('leases', {}, { imp_leases: 'stays' })).toThrow('impID');
});

test('it checks the reference and cascade rather than accepting a field named impID', async () => {
  const ctx = await setupTest();

  const catalog = await openTableCatalog(
    ctx.db,
    { imp_leases: { ...LEASE_COLUMNS.imp_leases, impID: 'label', label: 'imp_id' } },
    [],
  );

  expect(() => catalog.register('leases', {}, { imp_leases: 'stays' })).toThrow('impID');
});

test('it rejects undeclared secret columns', async () => {
  const ctx = await setupTest();

  expect(() =>
    ctx.catalog.register('leases', {}, { imp_leases: 'stays' }, { imp_leases: ['missing'] }),
  ).toThrow('secret');
});

test('it reserves cold boot history to the core', async () => {
  const ctx = await setupTest();

  expect(() => ctx.catalog.register('other', {}, { imp_cold_boots: 'right' })).toThrow(
    'already owned',
  );
});

test('it refuses an owner that is not in the part list', async () => {
  const ctx = await setupTest();

  ctx.catalog.register('scores', {}, { imp_leases: 'stays' });

  expect(() => {
    ctx.catalog.requireOwners(new Set(['awards']));
  }).toThrow('Unregistered table owner: scores');
});

test('it refuses a claim by a different part even if the declared owner has yet to start', async () => {
  const ctx = await setupTest();

  const catalog = await openTableCatalog(ctx.db, LEASE_COLUMNS, [], {
    declaredOwners: { imp_leases: { feature: 'leases', rule: 'stays' } },
  });

  expect(() => catalog.register('costs', {}, { imp_leases: 'stays' })).toThrow(
    'Wrong table owner: imp_leases',
  );
});

test('it refuses revocation rights when a part declares that its rows stay', async () => {
  const ctx = await setupTest();

  const catalog = await openTableCatalog(ctx.db, LEASE_COLUMNS, [], {
    declaredOwners: { imp_leases: { feature: 'leases', rule: 'stays' } },
  });

  expect(() => catalog.register('leases', {}, { imp_leases: 'right' })).toThrow(
    'Wrong table rule: imp_leases',
  );
});

test('it opens with no parts when the physical tables of omitted parts are absent', async () => {
  const ctx = await setupTest();
  const layout = await readTableLayout(ctx.db);

  const catalog = await openTableCatalog(ctx.db, { parcels: { id: 'id' } }, [...layout.keys()], {
    parts: 'none',
  });

  expect(() => {
    catalog.requireOwners(new Set());
  }).not.toThrow();
});

test('it refuses an unowned physical table even when running with no parts', async () => {
  const ctx = await setupTest();
  const layout = await readTableLayout(ctx.db);

  const existing = [...layout.keys()].filter((name) => name !== 'imp_leases');

  const catalog = await openTableCatalog(ctx.db, LEASE_COLUMNS, existing, { parts: 'none' });

  expect(() => {
    catalog.requireOwners(new Set());
  }).toThrow('No owner for imp_leases');
});
