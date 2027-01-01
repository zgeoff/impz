import { Database } from 'bun:sqlite';
import { expect, onTestFinished, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openImpDatabase } from '../../core/events/open-imp-database';
import { REGISTERED_MIGRATIONS } from '../../impd/registered-migrations';
import { dumpSchema } from './dump-schema';

async function setupTest() {
  const db = await openImpDatabase(
    new Database(':memory:'),
    () => 0,
    undefined,
    REGISTERED_MIGRATIONS,
  );

  onTestFinished(() => db.destroy());

  return { db };
}

test('it matches the committed db.ts', async () => {
  const ctx = await setupTest();

  const committed = readFileSync(join(import.meta.dir, 'db.ts'), 'utf8');

  const rendered = await dumpSchema(ctx.db);

  expect(rendered).toBe(committed);
});

test('it renders the same file twice', async () => {
  const ctx = await setupTest();
  const first = await dumpSchema(ctx.db);
  const second = await dumpSchema(ctx.db);

  expect(second).toBe(first);
});

test('it reads a text primary key as never null', async () => {
  const ctx = await setupTest();
  const rendered = await dumpSchema(ctx.db);

  expect(rendered).toInclude(
    'export interface TokenSshKeys {\n  comment: string;\n  created_at: number;\n  fingerprint: string;\n  id: string;\n',
  );
});
