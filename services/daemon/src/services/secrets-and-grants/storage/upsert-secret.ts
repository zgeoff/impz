import { randomBytes } from 'node:crypto';
import type { BrokerRule } from '@impz/api';
import invariant from 'tiny-invariant';
import { isRefused } from '../../../core/tables/refused';
import type { Trx } from '../../../core/tables/types';
import type { LiveCheck, LiveGuard } from '../../../platform/db/types';
import { requireAllowed } from '../../access/principal/require-allowed';
import { formatBindingColumns } from './format-binding-columns';
import { readSecret, toSecretRecord } from './read-secret';
import { resolveSecretTables } from './resolve-secret-tables';
import type { NewSecret, SecretRecord, SecretRow, SecretTableSource, SecretTables } from './types';

export type ReplaceOutcome =
  | {
      readonly kind: 'saved';
      readonly secret: SecretRecord;
      readonly oldValueFile: string | null;
      readonly droppedGrants: number;
    }
  | { readonly kind: 'binding-changed' };

// null when the name is taken
export function createSecret(
  source: SecretTableSource,
  secret: Readonly<NewSecret>,
  check?: LiveCheck,
): Promise<SecretRecord | null> {
  return withSecretWrite(source, async (storage, trx, atMs) => {
    await check?.(storage.readLegacyQueries(trx));

    const existing = await readSecret(storage, secret.name, trx);

    return existing === undefined ? insertSecret(storage, trx, secret, atMs) : null;
  });
}

export function upsertSecret(
  source: SecretTableSource,
  secret: Readonly<NewSecret>,
  rebind: boolean,
  check?: LiveCheck,
): Promise<ReplaceOutcome> {
  return withSecretWrite(source, async (storage, trx, atMs): Promise<ReplaceOutcome> => {
    await check?.(storage.readLegacyQueries(trx));

    const existing = await readSecret(storage, secret.name, trx);

    if (existing === undefined) {
      const made = await insertSecret(storage, trx, secret, atMs);

      return { kind: 'saved', secret: made, oldValueFile: null, droppedGrants: 0 };
    }

    const isRotation = isSameBinding(existing, secret);

    if (!isRotation && !rebind) {
      return { kind: 'binding-changed' };
    }

    const droppedGrants = isRotation ? 0 : await dropSecretGrants(storage, trx, secret.name);

    const row = buildRow(secret, {
      generation: isRotation ? existing.generation : createGeneration(),
      createdAtMs: existing.createdAt.getTime(),
    });

    await storage.tables.put(trx, 'secrets', row);

    await storage.tables.put(trx, 'secret_file_removals', {
      value_file: existing.valueFile,
      created_at: atMs,
    });

    return {
      kind: 'saved',
      secret: toSecretRecord(row),
      oldValueFile: existing.valueFile,
      droppedGrants,
    };
  });
}

// the name of the value file that the secret had, or null when there is no such secret
export function removeSecret(
  source: SecretTableSource,
  name: string,
  guard?: LiveGuard,
): Promise<string | null> {
  return withSecretWrite(source, async (storage, trx, atMs) => {
    const live = await guard?.(storage.readLegacyQueries(trx));

    requireAllowed(live, 'manage', { on: 'host' });

    const secrets = storage.tables.select(trx).from('secrets');

    const [existing] = await secrets.where('name', '=', name).list();

    if (existing === undefined) {
      return null;
    }

    await dropSecretGrants(storage, trx, name);

    await storage.tables.remove(trx, 'secrets', { name });

    await storage.tables.put(trx, 'secret_file_removals', {
      value_file: existing.value_file,
      created_at: atMs,
    });

    return existing.value_file;
  });
}

// Writes each row whose name the host has no secret for, and returns the names written.
export function createRestoredSecrets(
  source: SecretTableSource,
  rows: readonly SecretRow[],
): Promise<string[]> {
  return withSecretWrite(source, async (storage, trx) => {
    const existing = await storage.tables.select(trx).from('secrets').list();

    const taken = new Set(existing.map((row) => row.name));

    const written: string[] = [];

    // the first of two rows of one name wins
    for (const row of rows) {
      if (!taken.has(row.name)) {
        taken.add(row.name);

        await storage.tables.insert(trx, 'secrets', row);

        written.push(row.name);
      }
    }

    return written;
  });
}

async function withSecretWrite<T>(
  source: SecretTableSource,
  write: (storage: SecretTables, trx: Trx, atMs: number) => Promise<T>,
): Promise<T> {
  const storage = await resolveSecretTables(source);
  const result = await storage.transact((trx, atMs) => write(storage, trx, atMs));

  invariant(!isRefused(result), 'Secret writers throw their refusals.');

  return result;
}

async function insertSecret(
  storage: SecretTables,
  trx: Trx,
  secret: Readonly<NewSecret>,
  atMs: number,
): Promise<SecretRecord> {
  const row = buildRow(secret, { generation: createGeneration(), createdAtMs: atMs });

  await storage.tables.insert(trx, 'secrets', row);

  return toSecretRecord(row);
}

function buildRow(
  secret: Readonly<NewSecret>,
  kept: Readonly<{ generation: string; createdAtMs: number }>,
): SecretRow {
  return {
    name: secret.name,
    kind: secret.kind,
    rules: JSON.stringify(secret.rules),
    env: JSON.stringify(secret.env ?? []),
    ...formatBindingColumns(secret),
    generation: kept.generation,
    value_file: secret.valueFile,
    created_at: kept.createdAtMs,
  };
}

function createGeneration(): string {
  return randomBytes(16).toString('hex');
}

type Binding = Pick<NewSecret, 'kind' | 'rules' | 'oauth' | 'githubApp'>;

function isSameBinding(left: Readonly<Binding>, right: Readonly<Binding>): boolean {
  return (
    left.kind === right.kind &&
    toBindingKey(left.rules) === toBindingKey(right.rules) &&
    JSON.stringify(formatBindingColumns(left)) === JSON.stringify(formatBindingColumns(right))
  );
}

function toBindingKey(rules: readonly BrokerRule[]): string {
  const canonical = rules
    .map(
      (rule) =>
        [
          rule.host,
          rule.header.toLowerCase(),
          rule.scheme,
          rule.user ?? null,
          rule.upstream ?? null,
          rule.identity === true,
        ] as const,
    )
    .toSorted((x, y) => `${x[0]}\n${x[1]}`.localeCompare(`${y[0]}\n${y[1]}`));

  return JSON.stringify(canonical);
}

// A grant is a right, so it goes from a claimed imp too.
async function dropSecretGrants(storage: SecretTables, trx: Trx, name: string): Promise<number> {
  const grants = await storage.tables
    .select(trx)
    .from('grants')
    .where('secret_name', '=', name)
    .list();

  for (const grant of grants) {
    await storage.tables.revokeFor(trx, grant.impID, 'grants', { secret_name: name });
  }

  return grants.length;
}
