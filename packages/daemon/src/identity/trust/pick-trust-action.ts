import type { HostKey } from '@impz/api';
import type { TrustedIssuerRecord } from '../../platform/db/list-trusted-issuers';

export interface WantedTrust {
  readonly name: string;
  readonly key: HostKey;
}

export type TrustAction =
  | { readonly action: 'insert' }
  | { readonly action: 'unchanged'; readonly stored: TrustedIssuerRecord }
  | { readonly action: 'self' }
  | { readonly action: 'conflict'; readonly stored: TrustedIssuerRecord };

// Chooses what trusting the wanted host does. The same name, issuer and key again changes nothing.
// A name or an issuer that is stored with anything different is a conflict, and this host's own
// issuer is never trusted.
export function pickTrustAction(
  wanted: Readonly<WantedTrust>,
  stored: readonly TrustedIssuerRecord[],
  selfIssuer: string,
): TrustAction {
  if (wanted.key.kid === selfIssuer) {
    return { action: 'self' };
  }

  const sameName = stored.find((record) => record.name === wanted.name);
  const sameIssuer = stored.find((record) => record.issuer === wanted.key.kid);

  if (sameName !== undefined) {
    return isSameTrust(sameName, wanted)
      ? { action: 'unchanged', stored: sameName }
      : conflict(sameName);
  }

  return sameIssuer === undefined ? { action: 'insert' } : conflict(sameIssuer);
}

function isSameTrust(
  record: Readonly<TrustedIssuerRecord>,
  wanted: Readonly<WantedTrust>,
): boolean {
  const [only] = record.keys;

  return record.issuer === wanted.key.kid && record.keys.length === 1 && only?.x === wanted.key.x;
}

function conflict(stored: TrustedIssuerRecord): TrustAction {
  return { action: 'conflict', stored };
}
