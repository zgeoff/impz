import type { BoundSshKey } from '../../identity/auth/token-store';
import { formatKeyFingerprint } from '../../imps/ssh/authorized-keys';
import type { AuthorizedKey, AuthorizedKeys } from '../../imps/ssh/authorized-keys';
import { toLegacyGrants } from '../../platform/principal/to-legacy-grants';
import type { Principal } from '../../platform/principal/types';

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
