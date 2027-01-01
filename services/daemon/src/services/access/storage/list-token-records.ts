import { AccessGrantSchema } from '@impz/api';
import type { AccessGrant, Scope } from '@impz/api';
import * as z from 'zod';
import type { GrantableSecret } from '../../../api/types';
import { isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { Trx } from '../../../core/tables/types';
import type { HostCheck } from '../../../core/write-imp/ask';
import { toImpAttributes } from '../../../core/write-imp/to-imp-attributes';
import type { Rows } from '../generated-tables';
import { toLegacyGrants } from '../principal/to-legacy-grants';
import { ImpsSchema } from './imps-schema';
import { pickReachedImpIds } from './pick-reached-imp-ids';
import type { AccessTables } from './types';

type SshKeyRow = Rows['own']['token_ssh_keys'];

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
  readonly readGrantable?: (trx: Trx) => Promise<GrantableSecret[] | Refused>;
  readonly imageRefPrefix?: string | null;

  // runs in the update's transaction before any write
  readonly check?: (trx: Trx) => Promise<Refused | null>;

  // runs first in the update's transaction
  readonly by?: HostCheck;
}

export interface TokenSshKeyRecord {
  readonly id: string;
  readonly tokenId: string;
  readonly fingerprint: string;

  readonly publicKey: string;
  readonly comment: string;
  readonly createdAt: Date;
}

export async function listTokenRecords(storage: AccessTables, trx?: Trx): Promise<TokenRecord[]> {
  const rows = await storage.tables.select(trx).from('tokens').orderBy('name', 'asc').list();

  return rows.flatMap((row) => {
    const record = readTokenRecord(row);

    if (record === null) {
      logUnreadable(storage, row);

      return [];
    }

    return [record];
  });
}

export async function listTokenSshKeyRecords(
  storage: AccessTables,
  trx?: Trx,
): Promise<TokenSshKeyRecord[]> {
  const rows = await storage.tables
    .select(trx)
    .from('token_ssh_keys')
    .orderBy('created_at', 'asc')
    .list();

  return rows.map((row) => toTokenSshKeyRecord(row));
}

export function writeTokenRecord(
  storage: AccessTables,
  token: Readonly<TokenRecord>,
  keys: readonly TokenSshKeyRecord[],
  by?: HostCheck,
): Promise<Refused | null> {
  return runCheckedWrite(storage, by, async (trx) => {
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

interface UpdatedToken {
  readonly grantable: GrantableSecret[];
  readonly imageRefPrefix: string | null;
  readonly dropped: number;
  readonly reduced: boolean;
}

// null when the host holds no such token that impd can read
export function updateTokenRecord(
  storage: AccessTables,
  id: string,
  change: Readonly<TokenChange>,
): Promise<UpdatedToken | Refused | null> {
  return storage.transact<UpdatedToken | Refused | null>(async (trx) => {
    const denied = await change.by?.(trx);

    if (isRefused(denied)) {
      return denied;
    }

    const [row] = await storage.tables.select(trx).from('tokens').where('id', '=', id).list();

    if (row === undefined) {
      return null;
    }

    const reach = readReach(row);

    if (reach === null) {
      logUnreadable(storage, row);

      return null;
    }

    const refused = await change.check?.(trx);

    if (isRefused(refused)) {
      return refused;
    }

    const old = GrantableSchema.parse(JSON.parse(row.grantable));
    const grantable = change.readGrantable === undefined ? old : await change.readGrantable(trx);

    if (isRefused(grantable)) {
      return grantable;
    }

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

    const imps = await storage.listImps('all', trx);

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

export function removeTokenRecord(
  storage: AccessTables,
  id: string,
  by?: HostCheck,
): Promise<Refused | null> {
  return runCheckedWrite(storage, by, async (trx) => {
    await storage.tables.remove(trx, 'token_ssh_keys', { token_id: id });
    await storage.tables.remove(trx, 'tokens', { id });
  });
}

export function writeTokenSshKeyRecord(
  storage: AccessTables,
  key: Readonly<TokenSshKeyRecord>,
  by?: HostCheck,
): Promise<Refused | null> {
  return runCheckedWrite(storage, by, (trx) =>
    storage.tables.insert(trx, 'token_ssh_keys', toSshKeyRow(key)),
  );
}

export function removeTokenSshKeyRecord(
  storage: AccessTables,
  id: string,
  by?: HostCheck,
): Promise<Refused | null> {
  return runCheckedWrite(storage, by, async (trx) => {
    await storage.tables.remove(trx, 'token_ssh_keys', { id });
  });
}

// The caller is checked first in the transaction of the write.
function runCheckedWrite(
  storage: AccessTables,
  by: HostCheck | undefined,
  write: (trx: Trx) => Promise<void>,
): Promise<Refused | null> {
  return storage.transact<Refused | null>(async (trx) => {
    const refused = await by?.(trx);

    if (isRefused(refused)) {
      return refused;
    }

    await write(trx);

    return null;
  });
}

type TokenRow = Rows['own']['tokens'];

function logUnreadable(storage: AccessTables, row: Readonly<Pick<TokenRow, 'id'>>): void {
  storage.log.error('token {id} stores grants that impd cannot read, so it is disabled', {
    id: row.id,
  });
}

function toSshKeyRow(key: Readonly<TokenSshKeyRecord>): SshKeyRow {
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
export function readTokenRecord(row: Readonly<TokenRow>): TokenRecord | null {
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
function readStoredGrants(row: Readonly<Pick<TokenRow, 'grants'>>): StoredGrants {
  if (row.grants === null) {
    return { readable: true, grants: null };
  }

  const parsed = StoredGrantsSchema.safeParse(row.grants);

  return parsed.success ? { readable: true, grants: parsed.data } : { readable: false };
}

// The grants that a token holds: its stored grants, or the one that its scope and imps make
function readReach(row: Readonly<Pick<TokenRow, 'grants' | 'scope' | 'imps'>>) {
  const stored = readStoredGrants(row);

  if (!stored.readable) {
    return null;
  }

  const imps: unknown = row.imps === null ? null : JSON.parse(row.imps);

  return stored.grants ?? toLegacyGrants({ scope: row.scope, imps: ImpsSchema.parse(imps) });
}

function toTokenSshKeyRecord(row: Readonly<SshKeyRow>): TokenSshKeyRecord {
  return {
    id: row.id,
    tokenId: row.token_id,
    fingerprint: row.fingerprint,
    publicKey: row.public_key,
    comment: row.comment,
    createdAt: new Date(row.created_at),
  };
}
