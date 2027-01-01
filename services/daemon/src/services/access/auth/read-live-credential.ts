import type { CredentialQueries, LiveCredential, Principal } from '../../../api/types';
import { buildRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import { buildCredentialGoneRefusal } from '../build-credential-gone-refusal';
import { describeExpired } from '../principal/describe-expired';
import { pickCredentialVerdict } from '../principal/pick-credential-verdict';
import type { FoundCredentialRows } from '../principal/pick-credential-verdict';
import { pickFreshPrincipal } from '../principal/pick-fresh-principal';
import { readTokenRecord } from '../storage/list-token-records';
import type { TokenRecord } from '../storage/list-token-records';

// Answers UNAUTHORIZED when the credential was removed or ended, FORBIDDEN when it expired, and
// else the principal as its token's row holds it now, for a write that decides again.
export async function readLiveCredential(
  queries: CredentialQueries,
  principal: Readonly<Principal>,
  nowMs: number,
): Promise<LiveCredential | Refused> {
  const found = await readFoundRows(queries, principal);

  const verdict = pickCredentialVerdict(principal, found.rows, nowMs);

  if (verdict.kind === 'removed') {
    return buildCredentialGoneRefusal();
  }

  if (verdict.kind === 'expired') {
    return buildRefused('FORBIDDEN', describeExpired(principal));
  }

  const tokenId = findBackingTokenId(principal);

  return {
    principal: pickFreshPrincipal(principal, found.records.get(tokenId ?? '')),
    nowMs,
  };
}

// the rows that make the principal's credential live, read together
async function readFoundRows(
  queries: CredentialQueries,
  principal: Readonly<Principal>,
): Promise<{
  readonly rows: FoundCredentialRows;
  readonly records: ReadonlyMap<string, TokenRecord>;
}> {
  const ids = [...principal.revokedBy];

  if (ids.length === 0) {
    return {
      rows: { tokens: new Set(), sshKeys: new Set(), own: new Set() },
      records: new Map(),
    };
  }

  const own = principal.ownCredential;

  const [tokenRows, sshKeys, isOwnLive] = await Promise.all([
    queries.selectFrom('tokens').selectAll().where('id', 'in', ids).execute(),
    principal.kind === 'ssh'
      ? queries.selectFrom('token_ssh_keys').select('id').where('id', 'in', ids).execute()
      : [],
    own?.readLive(queries),
  ]);

  const liveOwnIDs = own !== undefined && isOwnLive === true ? [own.id] : [];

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
