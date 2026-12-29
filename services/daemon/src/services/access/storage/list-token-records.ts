import { AccessGrantSchema } from '@impz/api';
import type { AccessGrant, Scope } from '@impz/api';
import type { Selectable } from 'kysely';
import * as z from 'zod';
import { toLegacyGrants } from '../../../platform/caller/to-legacy-grants';
import type { TokenSshKeys, Tokens } from '../../../platform/db/db';
import { ImpsSchema } from '../../../platform/db/imps-schema';
import { listImps } from '../../../platform/db/list-imps';
import type { ImpDatabase, ImpQueries } from '../../../platform/db/open-database';
import { toImpAttributes } from '../../../platform/db/to-imp-attributes';
import type { LiveGuard } from '../../../platform/db/types';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { pickReachedImpIds } from './pick-reached-imp-ids';

export interface GrantableSecret {
  readonly name: string;
  readonly generation: string;
}

export interface TokenRecord {
  readonly id: string;
  readonly name: string;
  readonly secretHash: string;
  readonly scope: Scope;
  readonly imps: readonly string[] | null;

  // null for a token from before grants, whose grants come from its scope and imps
  readonly grants: readonly AccessGrant[] | null;
  readonly grantable: readonly GrantableSecret[];

  readonly imageRefPrefix: string | null;
  readonly createdAt: Date;
}

export interface TokenChange {
  readonly readGrantable?: (trx: ImpQueries) => Promise<GrantableSecret[]>;
  readonly imageRefPrefix?: string | null;

  // runs in the update's transaction before any write; a throw rolls the update back
  readonly check?: (trx: ImpQueries) => Promise<void>;

  // runs first in the update's transaction
  readonly guard?: LiveGuard;
}

export interface TokenSshKeyRecord {
  readonly id: string;
  readonly tokenId: string;
  readonly fingerprint: string;

  readonly publicKey: string;
  readonly comment: string;
  readonly createdAt: Date;
}

export async function listTokenRecords(db: ImpDatabase): Promise<TokenRecord[]> {
  const rows = await db.selectFrom('tokens').selectAll().orderBy('name').execute();

  return rows.flatMap((row) => {
    const record = readTokenRecord(row);

    return record === null ? [] : [record];
  });
}

export async function listTokenSshKeyRecords(db: ImpDatabase): Promise<TokenSshKeyRecord[]> {
  const rows = await db.selectFrom('token_ssh_keys').selectAll().orderBy('created_at').execute();

  return rows.map((row) => toTokenSshKeyRecord(row));
}

export async function writeTokenRecord(
  db: ImpDatabase,
  token: Readonly<TokenRecord>,
  keys: readonly TokenSshKeyRecord[],
  check?: (trx: ImpQueries) => Promise<void>,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await check?.(trx);

    await trx
      .insertInto('tokens')
      .values({
        id: token.id,
        name: token.name,
        secret_hash: token.secretHash,
        scope: token.scope,
        imps: token.imps === null ? null : JSON.stringify(token.imps),
        grants: token.grants === null ? null : JSON.stringify(token.grants),
        grantable: JSON.stringify(token.grantable),
        image_ref_prefix: token.imageRefPrefix,
        created_at: token.createdAt.getTime(),
      })
      .execute();

    for (const key of keys) {
      await writeSshKeyRow(trx, key);
    }
  });
}

export function updateTokenRecord(
  db: ImpDatabase,
  id: string,
  change: Readonly<TokenChange>,
): Promise<{
  grantable: GrantableSecret[];
  imageRefPrefix: string | null;
  dropped: number;
} | null> {
  return db.transaction().execute(async (trx) => {
    await change.guard?.(trx);

    const row = await trx
      .selectFrom('tokens')
      .select(['id', 'scope', 'imps', 'grants', 'grantable', 'image_ref_prefix'])
      .where('id', '=', id)
      .executeTakeFirst();

    const reach = row === undefined ? null : readReach(row);

    if (row === undefined || reach === null) {
      return null;
    }

    await change.check?.(trx);

    const old = GrantableSchema.parse(JSON.parse(row.grantable));
    const grantable = change.readGrantable === undefined ? old : await change.readGrantable(trx);

    const imageRefPrefix =
      change.imageRefPrefix === undefined ? row.image_ref_prefix : change.imageRefPrefix;

    await trx
      .updateTable('tokens')
      .set({ grantable: JSON.stringify(grantable), image_ref_prefix: imageRefPrefix })
      .where('id', '=', id)
      .execute();

    const kept = new Set(grantable.map((secret) => secret.name));

    const removed = old.map((secret) => secret.name).filter((name) => !kept.has(name));

    if (removed.length === 0) {
      return { grantable, imageRefPrefix, dropped: 0 };
    }

    const imps = await listImps(trx);

    const impIds = pickReachedImpIds(
      reach,
      imps.map((imp) => toImpAttributes(imp)),
    );

    if (impIds.length === 0) {
      return { grantable, imageRefPrefix, dropped: 0 };
    }

    const dropped = await trx
      .deleteFrom('grants')
      .where('secret_name', 'in', removed)
      .where('imp_id', 'in', impIds)
      .executeTakeFirst();

    return { grantable, imageRefPrefix, dropped: Number(dropped.numDeletedRows) };
  });
}

export async function readTokenGrantable(
  db: ImpQueries,
  id: string,
): Promise<GrantableSecret[] | null> {
  const row = await db
    .selectFrom('tokens')
    .select('grantable')
    .where('id', '=', id)
    .executeTakeFirst();

  return row === undefined ? null : GrantableSchema.parse(JSON.parse(row.grantable));
}

export async function removeTokenRecord(
  db: ImpDatabase,
  id: string,
  guard?: LiveGuard,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await guard?.(trx);

    await trx.deleteFrom('token_ssh_keys').where('token_id', '=', id).execute();
    await trx.deleteFrom('tokens').where('id', '=', id).execute();
  });
}

export async function writeTokenSshKeyRecord(
  db: ImpDatabase,
  key: Readonly<TokenSshKeyRecord>,
  guard?: LiveGuard,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await guard?.(trx);
    await writeSshKeyRow(trx, key);
  });
}

export async function removeTokenSshKeyRecord(
  db: ImpDatabase,
  id: string,
  guard?: LiveGuard,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await guard?.(trx);

    await trx.deleteFrom('token_ssh_keys').where('id', '=', id).execute();
  });
}

async function writeSshKeyRow(
  db: Pick<ImpDatabase, 'insertInto'>,
  key: Readonly<TokenSshKeyRecord>,
): Promise<void> {
  await db
    .insertInto('token_ssh_keys')
    .values({
      id: key.id,
      token_id: key.tokenId,
      fingerprint: key.fingerprint,
      public_key: key.publicKey,
      comment: key.comment,
      created_at: key.createdAt.getTime(),
    })
    .execute();
}

const GrantableSchema = z.array(z.object({ name: z.string(), generation: z.string() }));

// null for a row whose grants impd cannot read: the token is disabled, so it never signs in and
// nothing widens its access.
export function readTokenRecord(row: Readonly<Selectable<Tokens>>): TokenRecord | null {
  const imps: unknown = row.imps === null ? null : JSON.parse(row.imps);
  const stored = readStoredGrants(row);

  if (!stored.readable) {
    return null;
  }

  return {
    id: row.id,
    name: row.name,
    secretHash: row.secret_hash,
    scope: row.scope,
    imps: ImpsSchema.parse(imps),
    grants: stored.grants,
    grantable: GrantableSchema.parse(JSON.parse(row.grantable)),
    imageRefPrefix: row.image_ref_prefix,
    createdAt: new Date(row.created_at),
  };
}

const StoredGrantsSchema = z
  .string()
  .transform((text, ctx): unknown => {
    try {
      const value: unknown = JSON.parse(text);

      return value;
    } catch {
      ctx.addIssue({ code: 'custom', message: 'grants is not JSON' });

      return z.NEVER;
    }
  })
  .pipe(z.array(AccessGrantSchema).min(1));

type StoredGrants =
  | { readonly readable: true; readonly grants: readonly AccessGrant[] | null }
  | { readonly readable: false };

// A row with no grants is a token from before grants. A row with grants that do not parse is
// unreadable, never a token from before grants: its scope and imps summarise grants it may not
// hold, so reading them would widen its access.
function readStoredGrants(row: Readonly<Pick<Tokens, 'id' | 'grants'>>): StoredGrants {
  if (row.grants === null) {
    return { readable: true, grants: null };
  }

  const parsed = StoredGrantsSchema.safeParse(row.grants);

  if (!parsed.success) {
    getImpdLogger('api').error(
      'token {id} stores grants that impd cannot read, so it is disabled',
      {
        id: row.id,
      },
    );

    return { readable: false };
  }

  return { readable: true, grants: parsed.data };
}

// The grants that a token holds: its stored grants, or the one that its scope and imps make
function readReach(row: Readonly<Pick<Tokens, 'id' | 'grants' | 'scope' | 'imps'>>) {
  const stored = readStoredGrants(row);

  if (!stored.readable) {
    return null;
  }

  const imps: unknown = row.imps === null ? null : JSON.parse(row.imps);

  return stored.grants ?? toLegacyGrants({ scope: row.scope, imps: ImpsSchema.parse(imps) });
}

function toTokenSshKeyRecord(row: Readonly<Selectable<TokenSshKeys>>): TokenSshKeyRecord {
  return {
    id: row.id,
    tokenId: row.token_id,
    fingerprint: row.fingerprint,
    publicKey: row.public_key,
    comment: row.comment,
    createdAt: new Date(row.created_at),
  };
}
