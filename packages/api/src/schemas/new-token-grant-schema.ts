import { AccessGrantInputSchema } from './access-grant-schema';
import type { AccessGrant } from './access-grant-schema';

const MAX_SELECTOR_ENTRIES = 32;

// A grant on a token that is being made. A stored grant, or one that an identity reports, may list
// more entries, so only a new token holds to this limit.
export const NewTokenGrantSchema = AccessGrantInputSchema.refine(isShortSelector, {
  message: `a selector lists at most ${MAX_SELECTOR_ENTRIES} entries of each kind`,
});

function isShortSelector(grant: Readonly<AccessGrant>): boolean {
  if (grant.on === 'all' || grant.on === 'self') {
    return true;
  }

  return [grant.on.projects, grant.on.owners, grant.on.names].every(
    (entries) => entries === undefined || entries.length <= MAX_SELECTOR_ENTRIES,
  );
}
