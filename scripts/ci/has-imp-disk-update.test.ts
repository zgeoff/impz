import { expect, test } from 'bun:test';
import { hasImpDiskUpdate } from './has-imp-disk-update';

test.each(['disk_grow_pending', 'disk_changed_at_ms'])(
  'it detects a literal SQL disk update of %s',
  (column) => {
    const source = `await sql\`UPDATE imps SET ${column} = 1\`.execute(db);`;

    expect(hasImpDiskUpdate('services/daemon/src/core/read.ts', source)).toBeTrue();
  },
);

test.each([
  'await sql`UPDATE imps SET error = NULL, disk_grow_pending = 1`.execute(db);',
  'await sql`UPDATE main.imps SET disk_changed_at_ms = 1`.execute(db);',
  'await sql`UPDATE "main"."imps" SET "disk_bytes" = 1`.execute(db);',
  "await sql`UPDATE main.imps SET error = 'missing state from boot', disk_bytes = 1`.execute(db);",
  'await sql`UPDATE imps SET error = (SELECT max(error) FROM imps), disk_bytes = 1`.execute(db);',
  'await sql`UPDATE main.imps AS imp SET (error, disk_bytes) = (NULL, 1)`.execute(db);',
])('it detects a disk write in %s', (source) => {
  expect(hasImpDiskUpdate('services/daemon/src/core/read.ts', source)).toBeTrue();
});

test.each([
  'await sql`UPDATE imps SET error = json_array(0, disk_bytes = 1)`.execute(db);',
  'await sql`UPDATE imps SET error = disk_bytes = 1`.execute(db);',
])('it ignores disk columns in the value assigned to another column in %s', (source) => {
  expect(hasImpDiskUpdate('services/daemon/src/core/read.ts', source)).toBeFalse();
});
