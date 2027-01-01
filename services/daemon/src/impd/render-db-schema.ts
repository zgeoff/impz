import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openImpDatabase } from '../core/events/open-imp-database';
import { dumpSchema } from '../platform/db/dump-schema';
import { REGISTERED_MIGRATIONS } from './registered-migrations';

const path = join(import.meta.dir, '../platform/db/db.ts');

// the dump writes no time, so a fixed clock does
const db = await openImpDatabase(':memory:', () => 0, undefined, REGISTERED_MIGRATIONS);
const next = await dumpSchema(db);

await db.destroy();

const current = readFileSync(path, { encoding: 'utf8', flag: 'a+' });

if (process.argv.includes('--check')) {
  if (next !== current) {
    console.error('dump-schema: db.ts differs from the migrations; run bun run render:db-schema');
    process.exit(1);
  }

  console.log('dump-schema: db.ts matches the migrations');
} else {
  writeFileSync(path, next);

  console.log(`dump-schema: ${next === current ? 'nothing new' : 'wrote db.ts'}`);
}
