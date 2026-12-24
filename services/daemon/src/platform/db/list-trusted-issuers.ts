import { HostKeySchema } from '@impz/api';
import type { HostKey } from '@impz/api';
import * as z from 'zod';
import { getImpdLogger } from '../process/get-impd-logger';
import type { ImpDatabase, ImpQueries } from './open-database';
import type { LiveGuard } from './types';

export interface TrustedIssuerRecord {
  readonly issuer: string;
  readonly kind: 'host';
  readonly name: string;
  readonly keys: readonly HostKey[];

  // where a move to this host goes, or null when the host was trusted with none
  readonly url: string | null;

  // whether an imp that this host moves here over a set keeps its grants
  readonly isGrantsKept: boolean;
  readonly createdAt: Date;
}

// The issuer's row as it stands in `db`, which a transaction's queries may be. A row that holds no
// host key reads as no issuer.
export async function readTrustedIssuer(
  db: ImpQueries,
  issuer: string,
): Promise<TrustedIssuerRecord | null> {
  const row = await db
    .selectFrom('trusted_issuers')
    .selectAll()
    .where('issuer', '=', issuer)
    .executeTakeFirst();

  return row === undefined ? null : readRecord(row);
}

// The host trusted under the name that `impz hosts trust` was given, or null when none is
export async function readTrustedIssuerByName(
  db: ImpQueries,
  name: string,
): Promise<TrustedIssuerRecord | null> {
  const row = await db
    .selectFrom('trusted_issuers')
    .selectAll()
    .where('name', '=', name)
    .executeTakeFirst();

  return row === undefined ? null : readRecord(row);
}

export async function listTrustedIssuers(db: ImpQueries): Promise<TrustedIssuerRecord[]> {
  const rows = await selectRows(db);

  return rows.flatMap((row) => {
    const record = readRecord(row);

    if (record === null) {
      getImpdLogger('api').error(
        'trusted issuer {issuer} is not a host with keys, so it is left out',
        {
          issuer: row.issuer,
        },
      );

      return [];
    }

    return [record];
  });
}

function selectRows(db: ImpQueries) {
  return db.selectFrom('trusted_issuers').selectAll().orderBy('name').execute();
}

type Row = Awaited<ReturnType<typeof selectRows>>[number];

function readRecord(row: Readonly<Row>): TrustedIssuerRecord | null {
  const keys = readKeys(row.keys);

  if (row.kind !== 'host' || keys === null) {
    return null;
  }

  return {
    issuer: row.issuer,
    kind: row.kind,
    name: row.name,
    keys,
    url: row.url,
    isGrantsKept: row.is_grants_kept === 1,
    createdAt: new Date(row.created_at),
  };
}

// Runs the guard first in its transaction, and lets `pick` choose from every stored row whether the
// row is written (`insert`) or its `isGrantsKept` is set (`update`). A row that the list leaves out comes to `pick` with no keys, because it still
// holds its name and issuer.
export function writeTrustedIssuer<Choice extends { readonly action: string }>(
  db: ImpDatabase,
  record: Readonly<TrustedIssuerRecord>,
  pick: (stored: readonly TrustedIssuerRecord[]) => Choice,
  guard?: LiveGuard,
): Promise<Choice> {
  return db.transaction().execute(async (trx) => {
    await guard?.(trx);

    const rows = await selectRows(trx);

    const stored = rows.map(
      (row): TrustedIssuerRecord =>
        readRecord(row) ?? {
          issuer: row.issuer,
          kind: 'host',
          name: row.name,
          keys: [],
          url: row.url,
          isGrantsKept: row.is_grants_kept === 1,
          createdAt: new Date(row.created_at),
        },
    );

    const choice = pick(stored);

    if (choice.action === 'insert') {
      await trx
        .insertInto('trusted_issuers')
        .values({
          issuer: record.issuer,
          kind: record.kind,
          name: record.name,
          keys: JSON.stringify(record.keys),
          url: record.url,
          is_grants_kept: record.isGrantsKept ? 1 : 0,
          created_at: record.createdAt.getTime(),
        })
        .execute();
    }

    if (choice.action === 'update') {
      await trx
        .updateTable('trusted_issuers')
        .set({ is_grants_kept: record.isGrantsKept ? 1 : 0 })
        .where('issuer', '=', record.issuer)
        .execute();
    }

    return choice;
  });
}

// Removes the host trusted under `name` and returns its issuer, or null when no host has the name.
export function removeTrustedIssuer(
  db: ImpDatabase,
  name: string,
  guard?: LiveGuard,
): Promise<string | null> {
  return db.transaction().execute(async (trx) => {
    await guard?.(trx);

    const row = await trx
      .deleteFrom('trusted_issuers')
      .where('name', '=', name)
      .returning('issuer')
      .executeTakeFirst();

    return row?.issuer ?? null;
  });
}

const KeysSchema = z.array(HostKeySchema).min(1);

function readKeys(text: string): HostKey[] | null {
  try {
    const parsed = KeysSchema.safeParse(JSON.parse(text));

    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
