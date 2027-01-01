import { formatImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import { isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { Trx } from '../../../core/tables/types';
import type { WritableImp } from '../../../core/write-imp/imp';
import { readSecret } from '../storage/read-secret';
import type { SecretTables } from '../storage/types';
import { buildGrantRefusal } from './build-grant-refusal';
import type { CopiedGrants, SkippedGrant, WantedGrant, WrittenGrant } from './types';
import { writeCheckedGrant } from './write-checked-grant';

interface WrittenCopy {
  readonly written: readonly { readonly secret: string; readonly grant: WrittenGrant }[];
  readonly skipped: readonly SkippedGrant[];
}

export async function writeCopiedGrants(
  storage: SecretTables,
  trx: Trx,
  imp: WritableImp,
  copied: Readonly<CopiedGrants>,
): Promise<WrittenCopy> {
  const written: { secret: string; grant: WrittenGrant }[] = [];
  const skipped: SkippedGrant[] = [];

  for (const entry of listWantedGrants(copied)) {
    if (entry.wanted === null) {
      skipped.push({
        secret: entry.secret,
        reason:
          'its filter or scope holds a key or a kind this impd does not know, or its scope names no owner, so the grant could cover more',
      });

      continue;
    }

    // a secret whose row can't be read costs the copy that one grant
    const answer = await toSettledResult(
      writeWantedGrant(storage, trx, imp, { ...entry.wanted, name: entry.secret }),
    );

    if (answer.status === 'rejected') {
      skipped.push({ secret: entry.secret, reason: getErrorMessage(answer.reason) });
    } else if (isRefused(answer.value)) {
      skipped.push({ secret: entry.secret, reason: answer.value.message });
    } else {
      written.push({ secret: entry.secret, grant: answer.value });
    }
  }

  return { written, skipped };
}

interface CopiedGrant {
  readonly secret: string;

  // null for a grant whose filter or scope this impd can't read
  readonly wanted: WantedGrant | null;
}

// A github-app grant needs a scope that names its owner, which the first two lists never hold, so a
// github-app secret here refuses the grant instead of granting a guessed owner.
function listWantedGrants(copied: Readonly<CopiedGrants>): CopiedGrant[] {
  return [
    ...copied.grants.map((secret) => ({ secret, wanted: {} })),
    ...copied.filteredGrants.map((grant) => ({
      secret: grant.secret,
      wanted: grant.filter === null ? null : { filter: grant.filter },
    })),
    ...copied.scopedGrants.map((grant) => ({
      secret: grant.secret,
      wanted:
        grant.scope === null
          ? null
          : {
              filter: grant.filter,
              scope: grant.scope,
              repoPins: grant.repoPins,
              binding: { clientID: grant.clientId, permissions: grant.permissions },
            },
    })),
  ];
}

interface NamedGrant extends WantedGrant {
  readonly name: string;
}

async function writeWantedGrant(
  storage: SecretTables,
  trx: Trx,
  imp: WritableImp,
  wanted: Readonly<NamedGrant>,
): Promise<WrittenGrant | Refused> {
  const secret = await readSecret(storage, wanted.name, trx);

  return secret === undefined
    ? buildGrantRefusal(formatImpRef(imp), wanted.name, { kind: 'no-secret' })
    : writeCheckedGrant(storage, trx, imp, { ...wanted, secret });
}
