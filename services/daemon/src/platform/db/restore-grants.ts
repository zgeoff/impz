import type { GrantFilter } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { ScopedGrant } from '../secrets/scoped-grant-schema';
import type { GrantAuthority, GrantOptions } from './create-checked-grant';
import type { ImpTarget } from './read-imp-by-target';

interface ImportedGrants {
  readonly grants: readonly string[];
  readonly filteredGrants: readonly { readonly secret: string; readonly filter: GrantFilter }[];

  // a list of its own in a header or manifest from 9.0.0; the lists above hold no scoped grant
  readonly scopedGrants?: readonly ScopedGrant[] | undefined;
}

export interface SkippedGrant {
  readonly secret: string;
  readonly reason: string;
}

interface RestoreGrantsDeps {
  readonly grants: {
    readonly addGrant: (
      target: ImpTarget,
      secretName: string,
      authority?: Readonly<GrantAuthority> | null,
      options?: Readonly<GrantOptions>,
    ) => Promise<void>;
  };
}

export async function restoreGrants(
  deps: RestoreGrantsDeps,
  imp: Readonly<ImpTarget>,
  imported: ImportedGrants,
): Promise<SkippedGrant[]> {
  const skipped: SkippedGrant[] = [];

  // A github-app grant needs a scope that names its owner, which these two lists never hold, so a
  // github-app secret here refuses the grant instead of granting a guessed owner.
  const unscoped = [
    ...imported.grants.map((secret) => ({ secret, filter: undefined })),
    ...imported.filteredGrants,
  ];

  for (const grant of unscoped) {
    try {
      await deps.grants.addGrant(imp, grant.secret, null, {
        filter: grant.filter,
      });
    } catch (error) {
      skipped.push({ secret: grant.secret, reason: getErrorMessage(error) });
    }
  }

  for (const grant of imported.scopedGrants ?? []) {
    if (grant.scope === null) {
      skipped.push({
        secret: grant.secret,
        reason:
          'its scope names no owner, or holds a key or a kind this impd does not know, so the grant could cover more',
      });

      continue;
    }

    try {
      await deps.grants.addGrant(imp, grant.secret, null, {
        filter: grant.filter,
        scope: grant.scope,
        repoPins: grant.repoPins,
        binding: {
          clientId: grant.clientId,
          permissions: grant.permissions,
        },
      });
    } catch (error) {
      skipped.push({ secret: grant.secret, reason: getErrorMessage(error) });
    }
  }

  return skipped;
}
