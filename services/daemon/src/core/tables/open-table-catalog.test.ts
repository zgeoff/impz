import { expect, test } from 'bun:test';
import { readTableLayout } from '../../platform/db/read-table-layout';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { openTableCatalog } from './open-table-catalog';

async function setupTest() {
  const ctx = await createTestDatabase();

  const columns = {
    unsettled_addresses: {
      impID: 'imp_id',
      service: 'service',
      attempt: 'attempt',
      kind: 'kind',
      formerPort: 'former_port',
      mayHaveSent: 'may_have_sent',
    },
  } as const;

  const catalog = await openTableCatalog(ctx.db, columns, []);

  return { db: ctx.db, catalog, columns };
}

test('it rejects a second owner of a table', async () => {
  const ctx = await setupTest();

  ctx.catalog.register('services', {}, { unsettled_addresses: 'stays' });

  expect(() => ctx.catalog.register('other', {}, { unsettled_addresses: 'right' })).toThrow(
    'already owned',
  );
});

test('it rejects duplicate registrations even for different tables', async () => {
  const ctx = await setupTest();

  ctx.catalog.register('services', {}, {});

  expect(() => ctx.catalog.register('services', {}, { unsettled_addresses: 'stays' })).toThrow(
    'already opened',
  );
});

test('it rejects a table assigned to both groups without claiming it', async () => {
  const ctx = await setupTest();

  expect(() =>
    ctx.catalog.register(
      'services',
      { unsettled_addresses: 'outlives' },
      { unsettled_addresses: 'right' },
    ),
  ).toThrow();

  expect(ctx.catalog.register('services', {}, { unsettled_addresses: 'stays' }).size).toBe(1);
});

test('it rejects ownership of a core table', async () => {
  const ctx = await setupTest();

  expect(() => ctx.catalog.register('services', { imps: true }, {})).toThrow('already owned');
});

test('it refuses an existing owner before registering a feature', async () => {
  const ctx = await setupTest();

  await expect(openTableCatalog(ctx.db, ctx.columns, ['unsettled_addresses'])).rejects.toThrow(
    'already registered',
  );
});

test('it requires every table to have a known owner', async () => {
  const ctx = await setupTest();

  expect(ctx.catalog.requireDeclaredTables).toThrowWithMessage(
    Error,
    /^the database has tables that this impd does not know: /v,
  );
});

test('it refuses a declared table with another column before its part opens it', async () => {
  const ctx = await setupTest();
  const layout = await readTableLayout(ctx.db, 'imps');

  const existing = [...layout.keys()].filter((name) => name !== 'unsettled_addresses');
  const { attempt: _, ...rest } = ctx.columns.unsettled_addresses;

  const catalog = await openTableCatalog(ctx.db, { unsettled_addresses: rest }, existing);

  expect(catalog.requireDeclaredTables).toThrow('Invalid columns: unsettled_addresses');
});

test('it refuses a declared table whose rows stay behind an imp before its part opens it', async () => {
  const ctx = await setupTest();

  ctx.db.sqlite.run('CREATE TABLE notes (id text PRIMARY KEY, imp_id text NOT NULL)');

  const layout = await readTableLayout(ctx.db, 'imps');

  const existing = [...layout.keys()].filter((name) => name !== 'notes');

  const catalog = await openTableCatalog(
    ctx.db,
    { notes: { id: 'id', impID: 'imp_id' } },
    existing,
    { declaredOwners: { notes: { feature: 'notes', rule: 'part' } } },
  );

  expect(catalog.requireDeclaredTables).toThrow('Expected an impID with cascading deletion: notes');
});

test('it refuses a declared table that no part opened', async () => {
  const ctx = await setupTest();

  expect(() => {
    ctx.catalog.requireOwners(new Set());
  }).toThrow('Unopened table: unsettled_addresses');
});

test('it rejects multiple fields mapped to one column', async () => {
  const ctx = await setupTest();

  const catalog = await openTableCatalog(
    ctx.db,
    { unsettled_addresses: { ...ctx.columns.unsettled_addresses, alias: 'imp_id' } },
    [],
  );

  expect(() => catalog.register('services', {}, { unsettled_addresses: 'stays' })).toThrow(
    'Invalid columns',
  );
});

test('it refuses to scope a per-imp table without the impID mapping', async () => {
  const ctx = await setupTest();

  const { impID, ...rest } = ctx.columns.unsettled_addresses;

  const catalog = await openTableCatalog(
    ctx.db,
    { unsettled_addresses: { ...rest, other: impID } },
    [],
  );

  expect(() => catalog.register('services', {}, { unsettled_addresses: 'stays' })).toThrow('impID');
});

test('it checks the reference and cascade rather than accepting a field named impID', async () => {
  const ctx = await setupTest();

  const catalog = await openTableCatalog(
    ctx.db,
    {
      unsettled_addresses: {
        ...ctx.columns.unsettled_addresses,
        impID: 'service',
        service: 'imp_id',
      },
    },
    [],
  );

  expect(() => catalog.register('services', {}, { unsettled_addresses: 'stays' })).toThrow('impID');
});

test('it rejects undeclared secret columns', async () => {
  const ctx = await setupTest();

  expect(() =>
    ctx.catalog.register(
      'services',
      {},
      { unsettled_addresses: 'stays' },
      { unsettled_addresses: ['missing'] },
    ),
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

  ctx.catalog.register('scores', {}, { unsettled_addresses: 'stays' });

  expect(() => {
    ctx.catalog.requireOwners(new Set(['awards']));
  }).toThrow('Unregistered table owner: scores');
});

test('it refuses a claim by a different part even if the declared owner has yet to start', async () => {
  const ctx = await setupTest();

  const catalog = await openTableCatalog(ctx.db, ctx.columns, [], {
    declaredOwners: { unsettled_addresses: { feature: 'services', rule: 'stays' } },
  });

  expect(() => catalog.register('costs', {}, { unsettled_addresses: 'stays' })).toThrow(
    'Wrong table owner: unsettled_addresses',
  );
});

test('it refuses revocation rights when a part declares that its rows stay', async () => {
  const ctx = await setupTest();

  const catalog = await openTableCatalog(ctx.db, ctx.columns, [], {
    declaredOwners: { unsettled_addresses: { feature: 'services', rule: 'stays' } },
  });

  expect(() => catalog.register('services', {}, { unsettled_addresses: 'right' })).toThrow(
    'Wrong table rule: unsettled_addresses',
  );
});

test('it opens with no parts when the physical tables of omitted parts are absent', async () => {
  const ctx = await setupTest();
  const layout = await readTableLayout(ctx.db, 'imps');

  const catalog = await openTableCatalog(ctx.db, { parcels: { id: 'id' } }, [...layout.keys()], {
    parts: 'none',
  });

  expect(catalog.requireDeclaredTables).not.toThrow();
});

test('it refuses an unowned physical table even when running with no parts', async () => {
  const ctx = await setupTest();
  const layout = await readTableLayout(ctx.db, 'imps');

  const existing = [...layout.keys()].filter((name) => name !== 'unsettled_addresses');

  const catalog = await openTableCatalog(ctx.db, ctx.columns, existing, { parts: 'none' });

  expect(catalog.requireDeclaredTables).toThrowWithMessage(
    Error,
    /: unsettled_addresses\. .*drop it/v,
  );
});
