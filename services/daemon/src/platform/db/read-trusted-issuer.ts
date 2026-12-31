import { HostKeySchema } from '@impz/api';
import type { HostKey } from '@impz/api';
import * as z from 'zod';
import type { ImpQueries } from './open-database';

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

interface Row {
  readonly issuer: string;
  readonly kind: string;
  readonly name: string;
  readonly keys: string;
  readonly url: string | null;
  readonly is_grants_kept: number;
  readonly created_at: number;
}

function readRecord(row: Row): TrustedIssuerRecord | null {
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

const KeysSchema = z.array(HostKeySchema).min(1);

function readKeys(text: string): HostKey[] | null {
  try {
    const parsed = KeysSchema.safeParse(JSON.parse(text));

    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
