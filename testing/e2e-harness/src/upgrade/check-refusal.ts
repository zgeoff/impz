import { Database } from 'bun:sqlite';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as z from 'zod';
import { checkHandover } from './check-checkpoint';

const [directory, phase] = z
  .tuple([z.string(), z.enum(['prepare', 'verify'])])
  .parse(process.argv.slice(2));

const clone = join(directory, 'probe');
const destination = join(clone, 'db', 'imp.sqlite');
const expected = join(directory, 'expected.sqlite');
const raw = readFileSync(join(directory, 'interrupted.json'), 'utf8');

const evidence = z
  .object({ ticket: z.object({ id: z.string(), imp_id: z.string() }) })
  .parse(JSON.parse(raw));

const ticket = evidence.ticket;
const backup = join(directory, 'db-copies', 'rehearsal.sqlite');

const saved = new Database(backup, { readonly: true });

if (phase === 'prepare') {
  mkdirSync(join(clone, 'db'), { recursive: true });
  mkdirSync(join(clone, 'db-copies'));
  copyFileSync(backup, join(clone, 'db-copies', 'rehearsal.sqlite'));

  const source = new Database(join(directory, 'db', 'imp.sqlite'), { readonly: true });

  const path = join(directory, 'before-probe.sqlite');

  source.query('VACUUM INTO ?').run(path);
  source.close();

  // Keep a committed change in the journal so a refusal that discards it fails too.
  const writer = new Database(path);

  writer.run(
    'PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE rehearsal_marker(value); INSERT INTO rehearsal_marker VALUES (1)',
  );

  copyFileSync(path, destination);
  copyFileSync(`${path}-wal`, `${destination}-wal`);
  writeFileSync(expected, writer.serialize());

  writer.close();
}

const observed = new Database(destination, { readonly: true });

checkHandover(saved, observed, ticket.imp_id, ticket.id);

if (!observed.serialize().equals(readFileSync(expected))) {
  throw new Error('Restore changed the committed database while refusing the handover');
}

observed.close();
saved.close();
