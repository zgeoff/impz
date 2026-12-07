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
  readonly createdAt: Date;
}

export async function listTrustedIssuers(db: ImpQueries): Promise<TrustedIssuerRecord[]> {
  const rows = await db.selectFrom('trusted_issuers').selectAll().orderBy('name').execute();

  return rows.flatMap((row) => {
    const keys = readKeys(row.keys);

    if (row.kind !== 'host' || keys === null) {
      getImpdLogger('api').error(
        'trusted issuer {issuer} is not a host with keys, so it is left out',
        {
          issuer: row.issuer,
        },
      );

      return [];
    }

    return [
      {
        issuer: row.issuer,
        kind: row.kind,
        name: row.name,
        keys,
        createdAt: new Date(row.created_at),
      },
    ];
  });
}

// Runs the guard first in its transaction, reads the stored rows, and lets `pick` choose from them
// whether the row is written. A choice whose action is not `insert` writes nothing.
export function writeTrustedIssuer<Choice extends { readonly action: string }>(
  db: ImpDatabase,
  record: Readonly<TrustedIssuerRecord>,
  pick: (stored: readonly TrustedIssuerRecord[]) => Choice,
  guard?: LiveGuard,
): Promise<Choice> {
  return db.transaction().execute(async (trx) => {
    await guard?.(trx);

    const stored = await listTrustedIssuers(trx);

    const choice = pick(stored);

    if (choice.action === 'insert') {
      await trx
        .insertInto('trusted_issuers')
        .values({
          issuer: record.issuer,
          kind: record.kind,
          name: record.name,
          keys: JSON.stringify(record.keys),
          created_at: record.createdAt.getTime(),
        })
        .execute();
    }

    return choice;
  });
}

export function removeTrustedIssuer(
  db: ImpDatabase,
  name: string,
  guard?: LiveGuard,
): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    await guard?.(trx);

    const row = await trx
      .deleteFrom('trusted_issuers')
      .where('name', '=', name)
      .returning('name')
      .executeTakeFirst();

    return row !== undefined;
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
