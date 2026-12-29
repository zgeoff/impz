import invariant from 'tiny-invariant';
import * as z from 'zod';
import { readStoredClaimKey } from '../../platform/db/to-imp-claim';
import type { ClaimToken, ClaimsSpec, OpenClaims } from '../write-imp/claim';
import { buildClaimToken } from './build-claim-token';

const TokenSchema = z.tuple([z.string(), z.string()]);

export function createClaims() {
  const owners = new Map<
    string,
    { readonly recover: ClaimsSpec['recover']; readonly order: number }
  >();

  const openClaims: OpenClaims = (spec) => {
    const feature = spec.feature;
    const recover = spec.recover;

    invariant(
      feature.trim() !== '' && typeof recover === 'function',
      'A claim owner requires recovery.',
    );

    invariant(!owners.has(feature), `Duplicate claim owner: ${feature}.`);

    owners.set(feature, { recover, order: owners.size });

    return {
      buildToken: (key) => buildClaimToken(feature, key),
      readKey: (imp) => {
        const stored = readStoredClaimKey(imp.claim);

        return stored?.feature === feature ? stored.key : null;
      },
    };
  };

  return {
    openClaims,
    requireToken: (token: ClaimToken) => {
      const parsed: unknown = JSON.parse(token);
      const [feature, key] = TokenSchema.parse(parsed);

      invariant(owners.has(feature), `No recovery registered for claim owner ${feature}.`);

      return { feature, key };
    },
    readRecovery: (feature: string) => owners.get(feature),
  };
}
