import { expect, test } from 'bun:test';
import { readImpById } from '../../platform/db/list-imps';
import { runMigrations } from '../../platform/db/run-migrations';
import { createUnmigratedDatabase } from './create-unmigrated-database';
import { seedProjectImp } from './seed-project-imp';
import { seedServicePort } from './seed-service-port';

test('it seeds the named service port on the imp', async () => {
  const db = createUnmigratedDatabase();

  await runMigrations(db);

  const imp = await seedProjectImp({ db }, { name: 'dev' });

  await seedServicePort(db, imp.id, { service: 'web', port: 3000 });

  const seeded = await readImpById(db, imp.id);

  expect(seeded?.servicePorts).toStrictEqual({ web: 3000 });
});
