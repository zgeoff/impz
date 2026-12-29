import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REGISTERED_MIGRATIONS } from '../../impd/registered-migrations';
import { dumpSchema } from './dump-schema';

test('it matches the committed db.ts', async () => {
  const committed = readFileSync(join(import.meta.dir, 'db.ts'), 'utf8');

  const rendered = await dumpSchema(REGISTERED_MIGRATIONS);

  expect(rendered).toBe(committed);
});

test('it renders the same file twice', async () => {
  const first = await dumpSchema(REGISTERED_MIGRATIONS);
  const second = await dumpSchema(REGISTERED_MIGRATIONS);

  expect(second).toBe(first);
});

test('it reads a text primary key as never null', async () => {
  const rendered = await dumpSchema(REGISTERED_MIGRATIONS);

  expect(rendered).toInclude(
    'export interface TokenSshKeys {\n  comment: string;\n  created_at: number;\n  fingerprint: string;\n  id: string;\n',
  );
});
