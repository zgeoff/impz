import { faker } from '@faker-js/faker';
import { buildMockHostKey } from '@impz/api/test-utils/build-mock-host-key';
import type { TrustedIssuerRecord } from '../../platform/db/list-trusted-issuers';

// A trusted host with one new key, whose issuer is that key's kid.
export function buildMockTrustedIssuerRecord(
  overrides: Partial<TrustedIssuerRecord> = {},
): TrustedIssuerRecord {
  const key = buildMockHostKey();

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
