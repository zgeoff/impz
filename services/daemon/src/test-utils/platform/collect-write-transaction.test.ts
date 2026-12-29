import { expect, test } from 'bun:test';
import { collectWriteTransaction } from './collect-write-transaction';

test('it returns the transaction that writes the table, from its begin to its commit', () => {
  const statements = [
    'select * from "tokens"',
    'begin',
    'select * from "tokens" where "id" in (?)',
    'insert into "grants" ("imp_id") values (?)',
    'commit',
    'select 1',
  ];

  expect(collectWriteTransaction(statements, 'grants')).toStrictEqual([
    'begin',
    'select * from "tokens" where "id" in (?)',
    'insert into "grants" ("imp_id") values (?)',
    'commit',
  ]);
});

test.each([
  { kind: 'an update', write: 'update "grants" set "x" = ?' },
  { kind: 'a delete', write: 'delete from "grants" where "id" = ?' },
  { kind: 'an insert that ignores duplicates', write: 'insert or ignore into "grants" values (?)' },
])('it finds a transaction whose write is $kind', (row) => {
  expect(collectWriteTransaction(['begin', row.write, 'rollback'], 'grants')).toStrictEqual([
    'begin',
    row.write,
    'rollback',
  ]);
});

test('it skips an earlier transaction that writes another table', () => {
  const statements = [
    'begin',
    'insert into "imps" ("id") values (?)',
    'commit',
    'begin',
    'insert into "grants" ("imp_id") values (?)',
    'commit',
  ];

  expect(collectWriteTransaction(statements, 'grants')).toStrictEqual([
    'begin',
    'insert into "grants" ("imp_id") values (?)',
    'commit',
  ]);
});

test('it returns nothing for a write outside a transaction', () => {
  const statements = ['begin', 'commit', 'insert into "grants" ("imp_id") values (?)'];

  expect(collectWriteTransaction(statements, 'grants')).toStrictEqual([]);
});

test('it ignores a write to a table whose name starts the same', () => {
  const statements = ['begin', 'insert into "grants_audit" ("id") values (?)', 'commit'];

  expect(collectWriteTransaction(statements, 'grants')).toStrictEqual([]);
});
