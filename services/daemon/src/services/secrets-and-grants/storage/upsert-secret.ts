import { randomBytes } from 'node:crypto';
import type { BrokerRule } from '@impz/api';
import invariant from 'tiny-invariant';
import { isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { Trx } from '../../../core/tables/types';
import { formatBindingColumns } from './format-binding-columns';
import { readSecret, toSecretRecord } from './read-secret';
import type { NewSecret, SecretRecord, SecretRow, SecretTables } from './types';

// Runs first in the write's transaction. A refusal leaves every row as it was.
type WriteCheck = (trx: Trx) => Promise<Refused | null>;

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
  storage: SecretTables,
  secret: Readonly<NewSecret>,
  check?: WriteCheck,
): Promise<SecretRecord | Refused | null> {
  return storage.transact(async (trx, atMs) => {
    const refused = await check?.(trx);

    if (isRefused(refused)) {
      return refused;
    }

    const existing = await readSecret(storage, secret.name, trx);

    return existing === undefined ? insertSecret(storage, trx, secret, atMs) : null;
  });
}

export function upsertSecret(
  storage: SecretTables,
  secret: Readonly<NewSecret>,
  rebind: boolean,
  check?: WriteCheck,
): Promise<ReplaceOutcome | Refused> {
  return storage.transact(async (trx, atMs): Promise<ReplaceOutcome | Refused> => {
    const refused = await check?.(trx);

    if (isRefused(refused)) {
      return refused;
    }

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
  storage: SecretTables,
  name: string,
  check?: WriteCheck,
): Promise<string | Refused | null> {
  return storage.transact(async (trx, atMs) => {
    const refused = await check?.(trx);

    if (isRefused(refused)) {
      return refused;
    }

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
export async function createRestoredSecrets(
  storage: SecretTables,
  rows: readonly SecretRow[],
): Promise<string[]> {
  const restored = await storage.transact(async (trx) => {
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

  invariant(!isRefused(restored), 'A restore of secrets never refuses.');

  return restored;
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
