import type { Principal } from '../../../platform/caller/types';
import type { ImpQueries } from '../../../platform/db/open-database';
import type { LiveCredential } from '../../../platform/db/types';
import { buildCredentialGoneError } from '../../../platform/errors/build-credential-gone-error';
import { pickCredentialVerdict } from '../principal/pick-credential-verdict';
import type { FoundCredentialRows } from '../principal/pick-credential-verdict';
import { pickFreshPrincipal } from '../principal/pick-fresh-principal';
import { readTokenRecord } from '../storage/list-token-records';
import type { TokenRecord } from '../storage/list-token-records';
import { buildCredentialExpiredError } from './build-credential-expired-error';

// Fails with UNAUTHORIZED when the credential was removed or ended, FORBIDDEN when it expired.
// Returns the principal as its token's row holds it now, for a write that decides again.
export async function requireLiveCredential(
  queries: ImpQueries,
  principal: Readonly<Principal>,
  nowMs: number,
): Promise<LiveCredential> {
  const found = await readFoundRows(queries, principal);

  const verdict = pickCredentialVerdict(principal, found.rows, nowMs);

  if (verdict.kind === 'removed') {
    throw buildCredentialGoneError();
  }

  if (verdict.kind === 'expired') {
    throw buildCredentialExpiredError(principal);
  }

  const tokenId = findBackingTokenId(principal);

  return {
    principal: pickFreshPrincipal(principal, found.records.get(tokenId ?? '')),
    nowMs,
  };
}

// the rows that make the principal's credential live, read together
async function readFoundRows(
  queries: ImpQueries,
  principal: Readonly<Principal>,
): Promise<{
  readonly rows: FoundCredentialRows;
  readonly records: ReadonlyMap<string, TokenRecord>;
}> {
  const ids = [...principal.revokedBy];

  if (ids.length === 0) {
    return {
      rows: { tokens: new Set(), sshKeys: new Set(), users: new Set(), own: new Set() },
      records: new Map(),
    };
  }

  const [tokenRows, sshKeys, users] = await Promise.all([
    queries.selectFrom('tokens').selectAll().where('id', 'in', ids).execute(),
    principal.kind === 'ssh'
      ? queries.selectFrom('token_ssh_keys').select('id').where('id', 'in', ids).execute()
      : [],
    principal.kind === 'oauth'
      ? queries.selectFrom('user').select('id').where('id', 'in', ids).execute()
      : [],
  ]);

  const own = principal.ownCredential;
  const liveOwnIDs = own?.isLive() === true ? [own.id] : [];

  // a row whose grants impd cannot read disables its token, as every other read of tokens does
  const records = new Map(
    tokenRows.flatMap((row) => {
      const record = readTokenRecord(row);

      return record === null ? [] : [[record.id, record] as const];
    }),
  );

  return {
    rows: {
      tokens: new Set(records.keys()),
      sshKeys: new Set(sshKeys.map((row) => row.id)),
      users: new Set(users.map((row) => row.id)),
      own: new Set(liveOwnIDs),
    },
    records,
  };
}

// token that an SSH key is bound to
function findBackingTokenId(principal: Readonly<Principal>): string | null {
  if (principal.kind === 'token' || principal.kind === 'dashboard') {
    return principal.credentialId;
  }

  return principal.kind === 'ssh'
    ? (principal.revokedBy.find((id) => id !== principal.credentialId) ?? null)
    : null;
}
