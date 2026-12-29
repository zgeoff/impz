import type { GrantNotCopied } from '@impz/api';
import { readTokenGrantable } from '../../services/access/storage/list-token-records';
import type { GrantableSecret } from '../../services/access/storage/list-token-records';
import { grantsCopyPart, listGrants, readClash, readSecret } from './create-checked-grant';
import { readRepoPins } from './read-repo-pins';
import type { ImpTransaction } from './with-imp-transaction';
import { writeGrant } from './write-grant';

export interface ForkAuthority {
  readonly tokenId: string | null;
  readonly grantable: readonly GrantableSecret[];
}

export type ForkGrantsOutcome =
  | { readonly kind: 'copied'; readonly notCopied: readonly GrantNotCopied[] }
  | { readonly kind: 'no-token' };

export async function createForkGrants(
  trx: ImpTransaction,
  fromImpId: string,
  toImpId: string,
  authority: Readonly<ForkAuthority> | null,
): Promise<ForkGrantsOutcome> {
  if (grantsCopyPart.rules.twin !== 'silent') {
    return { kind: 'copied', notCopied: [] };
  }

  const grants = await listGrants(trx, fromImpId);

  const current =
    authority === null || authority.grantable.length === 0 || authority.tokenId === null
      ? null
      : await readTokenGrantable(trx, authority.tokenId);

  if (authority !== null && authority.grantable.length > 0 && current === null) {
    return { kind: 'no-token' };
  }

  const notCopied: GrantNotCopied[] = [];

  for (const grant of grants) {
    const name = grant.secret;

    const secret = await readSecret(trx, name);

    // a token update since the call began may have taken it off the list
    const entry = authority?.grantable.find(
      (each) =>
        each.name === name &&
        current?.some((now) => now.name === name && now.generation === each.generation) === true,
    );

    if (authority !== null && (entry === undefined || secret?.generation !== entry.generation)) {
      notCopied.push({ secret: name, reason: 'not-grantable' });
    } else if (secret === undefined) {
      notCopied.push({ secret: name, reason: 'no-secret' });
    } else if ((await readClash(trx, toImpId, name, secret.rules)) === null) {
      await writeGrant(trx, toImpId, secret, {
        filter: grant.filter ?? undefined,
        scope: grant.scope,
        repoPins: await readRepoPins(trx, fromImpId, name),
      });
    } else {
      notCopied.push({ secret: name, reason: 'clash' });
    }
  }

  return { kind: 'copied', notCopied };
}
