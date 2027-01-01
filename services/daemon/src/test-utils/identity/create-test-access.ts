import { readImpdErrorCode } from '../../impd/read-impd-error-code';
import { createRevocations } from '../../services/access/auth/revocations';
import { createAccess } from '../../services/access/create-access';
import type { Access } from '../../services/access/types';

type AccessDeps = Parameters<typeof createAccess>[0];

// The access service on the test's database, for a host with no imp, no image, no secret and no
// credential but the ones that the test passes in.
export function createTestAccess(
  deps: Pick<AccessDeps, 'db'> &
    Partial<Omit<AccessDeps, 'sources'>> & { readonly now?: () => number },
): Access {
  const { now = Date.now, ...given } = deps;

  return createAccess({
    sources: {
      tokens: { authenticate: () => null },
      waysIn: [],
      now,
      tailnet: null,
    },
    revocations: createRevocations(),
    audit: { record: () => {} },
    readErrorCode: readImpdErrorCode,
    readCredential: () => Promise.reject(new Error('The test reads no credential in a write.')),
    readImp: () => Promise.resolve(null),
    readSecretGeneration: () => Promise.resolve(null),
    readImage: () => Promise.resolve(undefined),
    ...given,
  });
}
