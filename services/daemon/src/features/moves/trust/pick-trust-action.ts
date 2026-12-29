import type { HostKey } from '@impz/api';
import type { TrustedIssuerRecord } from '../../../platform/db/list-trusted-issuers';

export interface WantedTrust {
  readonly name: string;
  readonly key: HostKey;

  // where a move to the host goes, or null for a host trusted with none
  readonly url: string | null;
  readonly isGrantsKept: boolean;
}

export type TrustAction =
  | { readonly action: 'insert' }
  | { readonly action: 'unchanged'; readonly stored: TrustedIssuerRecord }

  // the same host again, with another `isGrantsKept`
  | { readonly action: 'update'; readonly stored: TrustedIssuerRecord }
  | { readonly action: 'self' }

  // the key is this host's own (`holder` is null) or is stored under another issuer
  | { readonly action: 'key-in-use'; readonly holder: TrustedIssuerRecord | null }
  | { readonly action: 'conflict'; readonly stored: TrustedIssuerRecord };

// Chooses what trusting the wanted host does. The same name, issuer, key and URL again changes
// nothing but `isGrantsKept`. Anything else stored under the name or the issuer is a conflict, this host's own issuer
// is never trusted, and a key of this host or of another issuer is refused.
export function pickTrustAction(
  wanted: Readonly<WantedTrust>,
  stored: readonly TrustedIssuerRecord[],
  self: Readonly<{ issuer: string; keyX: string }>,
): TrustAction {
  if (wanted.key.kid === self.issuer) {
    return { action: 'self' };
  }

  if (wanted.key.x === self.keyX) {
    return { action: 'key-in-use', holder: null };
  }

  const holder = stored.find(
    (record) =>
      record.issuer !== wanted.key.kid && record.keys.some((key) => key.x === wanted.key.x),
  );

  if (holder !== undefined) {
    return { action: 'key-in-use', holder };
  }

  const sameName = stored.find((record) => record.name === wanted.name);
  const sameIssuer = stored.find((record) => record.issuer === wanted.key.kid);

  if (sameName !== undefined) {
    if (!isSameTrust(sameName, wanted)) {
      return conflict(sameName);
    }

    return {
      action: sameName.isGrantsKept === wanted.isGrantsKept ? 'unchanged' : 'update',
      stored: sameName,
    };
  }

  return sameIssuer === undefined ? { action: 'insert' } : conflict(sameIssuer);
}

function isSameTrust(
  record: Readonly<TrustedIssuerRecord>,
  wanted: Readonly<WantedTrust>,
): boolean {
  const [only] = record.keys;

  return (
    record.issuer === wanted.key.kid &&
    record.keys.length === 1 &&
    only?.x === wanted.key.x &&
    record.url === wanted.url
  );
}

function conflict(stored: TrustedIssuerRecord): TrustAction {
  return { action: 'conflict', stored };
}
