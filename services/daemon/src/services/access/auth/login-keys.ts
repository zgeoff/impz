import { toLegacyGrants } from '../../../platform/caller/to-legacy-grants';
import type { Principal } from '../../../platform/caller/types';
import { formatKeyFingerprint } from '../../../platform/ssh/authorized-keys';
import type { AuthorizedKey, AuthorizedKeys } from '../../../platform/ssh/authorized-keys';
import type { BoundSshKey } from './token-store';

interface LoginKey {
  readonly key: AuthorizedKey;
  readonly principal: Principal;
}

export interface LoginKeys {
  readonly readLoginKey: (blob: Buffer) => LoginKey | null;
}

interface LoginKeysDeps {
  readonly findBound: (blob: Buffer) => BoundSshKey | null;
  readonly file: AuthorizedKeys | null;
  readonly hostId: string;
}

export function createLoginKeys(deps: Readonly<LoginKeysDeps>): LoginKeys {
  return {
    readLoginKey: (blob) => {
      const bound = deps.findBound(blob);

      if (bound !== null) {
        return {
          key: bound.key,
          principal: bound.principal,
        };
      }

      const key = deps.file?.readKey(blob) ?? null;

      if (key === null) {
        return null;
      }

      const fingerprint = formatKeyFingerprint(key.blob);
      const keyLabel = key.comment === '' ? key.type : key.comment;

      return {
        key,
        principal: {
          id: { iss: `host:${deps.hostId}`, sub: `ssh:${fingerprint}` },
          kind: 'ssh',
          display: `key ${keyLabel}`,
          leaseDisplay: keyLabel,
          grants: toLegacyGrants({ scope: 'manage', imps: null }),
          grantable: [],
          imageRefPrefix: null,
          credentialId: fingerprint,
          revokedBy: [],
          expiresAt: null,
          impId: null,
          canOwn: true,
        },
      };
    },
  };
}
