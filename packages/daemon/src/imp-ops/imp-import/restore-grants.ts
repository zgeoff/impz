import type { GrantFilter } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { ImpGrants } from '../imp-grants';
import type { ScopedGrant } from './scoped-grant-schema';

interface ImportedGrants {
  readonly grants: readonly string[];
  readonly filteredGrants: readonly { readonly secret: string; readonly filter: GrantFilter }[];

  // a list of its own in a header or manifest from 9.0.0; the lists above hold no scoped grant
  readonly scopedGrants?: readonly ScopedGrant[] | undefined;

  // false for a header or manifest from before 9.0.0, whose two lists above hold github-app grants
  readonly grantsScoped: boolean;
}

export interface SkippedGrant {
  readonly secret: string;
  readonly reason: string;
}

export async function restoreGrants(
  deps: Readonly<{ grants: Pick<ImpGrants, 'addGrant'> }>,
  imp: Readonly<ImpTarget>,
  imported: ImportedGrants,
): Promise<SkippedGrant[]> {
  const skipped: SkippedGrant[] = [];

  // From before 9.0.0, a grant of a github-app secret in these two lists covered every repo. From
  // 9.0.0, the source's secret of that name was of another kind, so a github-app secret here
  // refuses the grant instead of granting the whole installation.
  const unscoped = [
    ...imported.grants.map((secret) => ({ secret, filter: undefined })),
    ...imported.filteredGrants,
  ];

  for (const grant of unscoped) {
    try {
      await deps.grants.addGrant(imp, grant.secret, null, {
        filter: grant.filter,
        isUnscopedRestore: !imported.grantsScoped,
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
          'its scope holds a key or a kind this impd does not know, so the grant could cover more',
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
          installationId: grant.installationId,
          permissions: grant.permissions,
        },
      });
    } catch (error) {
      skipped.push({ secret: grant.secret, reason: getErrorMessage(error) });
    }
  }

  return skipped;
}
