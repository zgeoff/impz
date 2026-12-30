import { expect, test } from 'bun:test';
import { readTableLayout } from '../../platform/db/read-table-layout';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { openTableCatalog } from './open-table-catalog';

async function setupTest() {
  const ctx = await createTestDatabase();

  const columns = {
    checkpoints: {
      impID: 'imp_id',
      id: 'id',
      label: 'label',
      diskBytes: 'disk_bytes',
      sizeBytes: 'size_bytes',
      createdAtMs: 'created_at',
    },
  } as const;

  const catalog = await openTableCatalog(ctx.db, columns, []);

  return { db: ctx.db, catalog, columns };
}

test('it rejects a second owner of a table', async () => {
  const ctx = await setupTest();

  ctx.catalog.register('checkpoints', {}, { checkpoints: 'stays' });

  expect(() => ctx.catalog.register('other', {}, { checkpoints: 'right' })).toThrow(
    'already owned',
  );
});

test('it rejects duplicate registrations even for different tables', async () => {
  const ctx = await setupTest();

  ctx.catalog.register('checkpoints', {}, {});

  expect(() => ctx.catalog.register('checkpoints', {}, { checkpoints: 'stays' })).toThrow(
    'already opened',
  );
});

test('it rejects a table assigned to both groups without claiming it', async () => {
  const ctx = await setupTest();

  expect(() =>
    ctx.catalog.register('checkpoints', { checkpoints: 'outlives' }, { checkpoints: 'right' }),
  ).toThrow();

  expect(ctx.catalog.register('checkpoints', {}, { checkpoints: 'stays' }).size).toBe(1);
});

test('it rejects ownership of a core table', async () => {
  const ctx = await setupTest();

  expect(() => ctx.catalog.register('checkpoints', { imps: true }, {})).toThrow('already owned');
});

test('it refuses an existing owner before registering a feature', async () => {
  const ctx = await setupTest();

  await expect(openTableCatalog(ctx.db, ctx.columns, ['checkpoints'])).rejects.toThrow(
    'already registered',
  );
});

test('it requires every table to have a known owner', async () => {
  const ctx = await setupTest();

  expect(() => {
    ctx.catalog.requireOwners(new Set());
  }).toThrowWithMessage(Error, /^the database has tables that this impd does not know: /v);
});

test('it rejects multiple fields mapped to one column', async () => {
  const ctx = await setupTest();

  const catalog = await openTableCatalog(
    ctx.db,
    { checkpoints: { ...ctx.columns.checkpoints, alias: 'imp_id' } },
    [],
  );

  expect(() => catalog.register('checkpoints', {}, { checkpoints: 'stays' })).toThrow(
    'Invalid columns',
  );
});

test('it refuses to scope a per-imp table without the impID mapping', async () => {
  const ctx = await setupTest();

  const { impID, ...rest } = ctx.columns.checkpoints;

  const catalog = await openTableCatalog(ctx.db, { checkpoints: { ...rest, other: impID } }, []);

  expect(() => catalog.register('checkpoints', {}, { checkpoints: 'stays' })).toThrow('impID');
});

test('it checks the reference and cascade rather than accepting a field named impID', async () => {
  const ctx = await setupTest();

  const catalog = await openTableCatalog(
    ctx.db,
    { checkpoints: { ...ctx.columns.checkpoints, impID: 'label', label: 'imp_id' } },
    [],
  );

  expect(() => catalog.register('checkpoints', {}, { checkpoints: 'stays' })).toThrow('impID');
});

test('it rejects undeclared secret columns', async () => {
  const ctx = await setupTest();

  expect(() =>
    ctx.catalog.register('checkpoints', {}, { checkpoints: 'stays' }, { checkpoints: ['missing'] }),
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

  ctx.catalog.register('scores', {}, { checkpoints: 'stays' });

  expect(() => {
    ctx.catalog.requireOwners(new Set(['awards']));
  }).toThrow('Unregistered table owner: scores');
});

test('it refuses a claim by a different part even if the declared owner has yet to start', async () => {
  const ctx = await setupTest();

  const catalog = await openTableCatalog(ctx.db, ctx.columns, [], {
    declaredOwners: { checkpoints: { feature: 'checkpoints', rule: 'stays' } },
  });

  expect(() => catalog.register('costs', {}, { checkpoints: 'stays' })).toThrow(
    'Wrong table owner: checkpoints',
  );
});

test('it refuses revocation rights when a part declares that its rows stay', async () => {
  const ctx = await setupTest();

  const catalog = await openTableCatalog(ctx.db, ctx.columns, [], {
    declaredOwners: { checkpoints: { feature: 'checkpoints', rule: 'stays' } },
  });

  expect(() => catalog.register('checkpoints', {}, { checkpoints: 'right' })).toThrow(
    'Wrong table rule: checkpoints',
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

  const existing = [...layout.keys()].filter((name) => name !== 'checkpoints');

  const catalog = await openTableCatalog(ctx.db, ctx.columns, existing, { parts: 'none' });

  expect(() => {
    catalog.requireOwners(new Set());
  }).toThrowWithMessage(
    Error,
    'the database has tables that this impd does not know: checkpoints. Move each one to another database, or drop it, and start impd again',
  );
});
