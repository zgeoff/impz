import { faker } from '@faker-js/faker';
import type { HostKey } from '@impz/api';
import type { TrustedIssuer } from '../trust/types';

// A trusted host with one key, whose issuer is that key's kid.
export function buildMockTrustedIssuer(
  key: HostKey,
  overrides: Partial<TrustedIssuer> = {},
): TrustedIssuer {
  return {
    issuer: key.kid,
    kind: 'host',
    name: faker.string.alpha({ length: 10, casing: 'lower' }),
    keys: [key],
    url: null,
    isGrantsKept: false,
    createdAt: new Date(faker.number.int({ min: 1_700_000_000_000, max: 1_800_000_000_000 })),
    ...overrides,
  };
}
