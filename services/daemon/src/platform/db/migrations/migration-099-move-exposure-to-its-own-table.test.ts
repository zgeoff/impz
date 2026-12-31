import { expect, test } from 'bun:test';
import { REGISTERED_MIGRATIONS } from '../../../impd/registered-migrations';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runReleasedMigrations } from '../../../test-utils/platform/run-released-migrations';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrations } from '../run-migrations';

function setupTest() {
  const db = createUnmigratedDatabase();

  return {
    db,
    migrateToReleased: () => runReleasedMigrations(db),
    migrate: () => runMigrations(db, REGISTERED_MIGRATIONS),
    writeImps: (values: string) =>
      runSql(
        db,
        `INSERT INTO imps (id, name, project, slot, exposure, public_auth, public_user, public_hash,
           state, ip, vcpus, memory_mib, created_at, last_active_at)
         SELECT column1, column2, column3, column4, column5, column6, column7, column8,
           'stopped', column1, 1, 512, 1, 1
         FROM (VALUES ${values})`,
      ),
  };
}

test('it keeps an imp public across the migration', async () => {
  const ctx = setupTest();

  await ctx.migrateToReleased();

  await ctx.writeImps(`
    ('i1', 'open', NULL, 1, 'public', 'none', NULL, NULL),
    ('i2', 'keyed', 'shop', 2, 'public', 'token', NULL, 'hash-of-token'),
    ('i3', 'asked', NULL, 3, 'public', 'basic', 'guest', 'hash-of-password')
  `);

  const before = await runSql(
    ctx.db,
    `SELECT id AS imp_id, public_auth AS auth, public_user AS user, public_hash AS hash
     FROM imps ORDER BY id`,
  );

  await ctx.migrate();

  const after = await runSql(ctx.db, 'SELECT * FROM exposures ORDER BY imp_id');

  expect(after).toStrictEqual(before);

  expect(after).toStrictEqual([
    { imp_id: 'i1', auth: 'none', user: null, hash: null },
    { imp_id: 'i2', auth: 'token', user: null, hash: 'hash-of-token' },
    { imp_id: 'i3', auth: 'basic', user: 'guest', hash: 'hash-of-password' },
  ]);
});

test('it makes no private imp public, even one that kept an old credential', async () => {
  const ctx = setupTest();

  await ctx.migrateToReleased();

  await ctx.writeImps(`
    ('i1', 'private', NULL, 1, 'tailnet', NULL, NULL, NULL),
    ('i2', 'taken-off', NULL, 2, 'tailnet', 'token', NULL, 'hash-of-token')
  `);

  await ctx.migrate();

  await expect(runSql(ctx.db, 'SELECT * FROM exposures')).resolves.toStrictEqual([]);
});

test('it takes the exposure columns off the imps', async () => {
  const ctx = setupTest();

  await ctx.migrateToReleased();
  await ctx.migrate();

  const left = await runSql(
    ctx.db,
    `SELECT name FROM pragma_table_info('imps')
     WHERE name = 'exposure' OR name LIKE 'public%'`,
  );

  expect(left).toStrictEqual([]);
});

test.each([
  ['an unknown exposure', `'internet', 'none', NULL, NULL`],
  ['no way to sign in', `'public', NULL, NULL, NULL`],
  ['an unknown way to sign in', `'public', 'password', NULL, 'hash'`],
  ['a token without its hash', `'public', 'token', NULL, NULL`],
  ['a token with a user', `'public', 'token', 'guest', 'hash'`],
  ['a password without its hash', `'public', 'basic', 'guest', NULL`],
  ['a password without a user', `'public', 'basic', NULL, 'hash'`],
  ['a credential that nothing asks for', `'public', 'none', NULL, 'hash'`],
])('it refuses to start and changes nothing on a host with %s', async (_title, exposure) => {
  const ctx = setupTest();

  await ctx.migrateToReleased();

  await ctx.writeImps(`
    ('i1', 'fine', NULL, 1, 'public', 'token', NULL, 'hash-of-token'),
    ('i2', 'odd', 'shop', 2, ${exposure})
  `);

  await expect(ctx.migrate()).rejects.toThrow(
    'cannot tell whether these imps are public. Run the last impd on this host again, run impz unexpose for each of them, then upgrade: shop/odd (i2)',
  );

  await expect(
    runSql(ctx.db, 'SELECT id, exposure FROM imps WHERE id = ?', ['i1']),
  ).resolves.toStrictEqual([{ id: 'i1', exposure: 'public' }]);
});

test('it drops the row of a public imp that is removed', async () => {
  const ctx = setupTest();

  await ctx.migrateToReleased();
  await ctx.writeImps(`('i1', 'open', NULL, 1, 'public', 'none', NULL, NULL)`);
  await ctx.migrate();

  await runSql(ctx.db, `DELETE FROM imps WHERE id = 'i1'`);

  await expect(runSql(ctx.db, 'SELECT * FROM exposures')).resolves.toStrictEqual([]);
});
