import { expect, test } from 'bun:test';
import { countImpInserts } from './count-imp-inserts';

test.each([
  'db.insertInto(`imps`).values(row).execute();',
  'sql`INSERT INTO imps (id) VALUES (1)`.execute(db);',
  'db.run(\'insert or replace into "imps" (id) values (1)\');',
  'sql`REPLACE INTO "main"."imps" VALUES (1)`.execute(db);',
])('it counts one insert into imps in %s', (source) => {
  expect(countImpInserts('services/daemon/src/core/copy.ts', source)).toBe(1);
});
