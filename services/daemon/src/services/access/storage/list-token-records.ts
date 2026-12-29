import { AccessGrantSchema } from '@impz/api';
import type { AccessGrant, Scope } from '@impz/api';
import type { Selectable } from 'kysely';
import * as z from 'zod';
import { toLegacyGrants } from '../../../platform/caller/to-legacy-grants';
import type { TokenSshKeys, Tokens } from '../../../platform/db/db';
import { ImpsSchema } from '../../../platform/db/imps-schema';
import { listImps } from '../../../platform/db/list-imps';
import type { ImpQueries } from '../../../platform/db/open-database';
import { toImpAttributes } from '../../../platform/db/to-imp-attributes';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { pickReachedImpIds } from './pick-reached-imp-ids';
import { requireTokenWrite } from './require-token-write';
import { resolveAccessTables } from './resolve-access-tables';
import type { AccessTableSource, TokenWriteCheck } from './types';
import { withAccessWrite } from './with-access-write';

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
  readonly guard?: TokenWriteCheck;
}

export interface TokenSshKeyRecord {
  readonly id: string;
  readonly tokenId: string;
  readonly fingerprint: string;

  readonly publicKey: string;
  readonly comment: string;
  readonly createdAt: Date;
}

export async function listTokenRecords(source: AccessTableSource): Promise<TokenRecord[]> {
  const storage = await resolveAccessTables(source);
  const rows = await storage.tables.select().from('tokens').orderBy('name', 'asc').list();

  return rows.flatMap((row) => {
    const record = readTokenRecord(row);

    return record === null ? [] : [record];
  });
}

export async function listTokenSshKeyRecords(
  source: AccessTableSource,
): Promise<TokenSshKeyRecord[]> {
  const storage = await resolveAccessTables(source);

  const rows = await storage.tables
    .select()
    .from('token_ssh_keys')
    .orderBy('created_at', 'asc')
    .list();

  return rows.map((row) => toTokenSshKeyRecord(row));
}

export async function writeTokenRecord(
  source: AccessTableSource,
  token: Readonly<TokenRecord>,
  keys: readonly TokenSshKeyRecord[],
  check?: TokenWriteCheck,
): Promise<void> {
  await withAccessWrite(source, async (storage, trx) => {
    await requireTokenWrite(storage, trx, check);

    await storage.tables.insert(trx, 'tokens', {
      id: token.id,
      name: token.name,
      secret_hash: token.secretHash,
      scope: token.scope,
      imps: token.imps === null ? null : JSON.stringify(token.imps),
      grants: token.grants === null ? null : JSON.stringify(token.grants),
      grantable: JSON.stringify(token.grantable),
      image_ref_prefix: token.imageRefPrefix,
      created_at: token.createdAt.getTime(),
    });

    for (const key of keys) {
      await storage.tables.insert(trx, 'token_ssh_keys', toSshKeyRow(key));
    }
  });
}

export function updateTokenRecord(
  source: AccessTableSource,
  id: string,
  change: Readonly<TokenChange>,
): Promise<{
  grantable: GrantableSecret[];
  imageRefPrefix: string | null;
  dropped: number;
  reduced: boolean;
} | null> {
  return withAccessWrite(source, async (storage, trx) => {
    const queries = storage.readLegacyQueries(trx);

    await requireTokenWrite(storage, trx, change.guard);

    const [row] = await storage.tables.select(trx).from('tokens').where('id', '=', id).list();

    const reach = row === undefined ? null : readReach(row);

    if (row === undefined || reach === null) {
      return null;
    }

    await change.check?.(queries);

    const old = GrantableSchema.parse(JSON.parse(row.grantable));

    const grantable =
      change.readGrantable === undefined ? old : await change.readGrantable(queries);

    const imageRefPrefix =
      change.imageRefPrefix === undefined ? row.image_ref_prefix : change.imageRefPrefix;

    await storage.tables.put(trx, 'tokens', {
      ...row,
      grantable: JSON.stringify(grantable),
      image_ref_prefix: imageRefPrefix,
    });

    const kept = new Set(grantable.map((secret) => secret.name));

    const removed = old.map((secret) => secret.name).filter((name) => !kept.has(name));

    const reduced =
      old.some(
        (prior) =>
          !grantable.some(
            (next) => next.name === prior.name && next.generation === prior.generation,
          ),
      ) ||
      (row.image_ref_prefix !== null &&
        (imageRefPrefix === null || !row.image_ref_prefix.startsWith(imageRefPrefix)));

    if (removed.length === 0) {
      return { grantable, imageRefPrefix, dropped: 0, reduced };
    }

    const imps = await listImps(queries);

    const impIds = pickReachedImpIds(
      reach,
      imps.map((imp) => toImpAttributes(imp)),
    );

    if (impIds.length === 0) {
      return { grantable, imageRefPrefix, dropped: 0, reduced };
    }

    const dropped = await storage.dropGrants(trx, impIds, removed);

    return { grantable, imageRefPrefix, dropped, reduced };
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
  source: AccessTableSource,
  id: string,
  guard?: TokenWriteCheck,
): Promise<void> {
  await withAccessWrite(source, async (storage, trx) => {
    await requireTokenWrite(storage, trx, guard);

    await storage.tables.remove(trx, 'token_ssh_keys', { token_id: id });
    await storage.tables.remove(trx, 'tokens', { id });
  });
}

export async function writeTokenSshKeyRecord(
  source: AccessTableSource,
  key: Readonly<TokenSshKeyRecord>,
  guard?: TokenWriteCheck,
): Promise<void> {
  await withAccessWrite(source, async (storage, trx) => {
    await requireTokenWrite(storage, trx, guard);

    await storage.tables.insert(trx, 'token_ssh_keys', toSshKeyRow(key));
  });
}

export async function removeTokenSshKeyRecord(
  source: AccessTableSource,
  id: string,
  guard?: TokenWriteCheck,
): Promise<void> {
  await withAccessWrite(source, async (storage, trx) => {
    await requireTokenWrite(storage, trx, guard);

    await storage.tables.remove(trx, 'token_ssh_keys', { id });
  });
}

function toSshKeyRow(key: Readonly<TokenSshKeyRecord>): Selectable<TokenSshKeys> {
  return {
    id: key.id,
    token_id: key.tokenId,
    fingerprint: key.fingerprint,
    public_key: key.publicKey,
    comment: key.comment,
    created_at: key.createdAt.getTime(),
  };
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
