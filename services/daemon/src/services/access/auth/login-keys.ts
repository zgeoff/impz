import type { Principal } from '../../../api/types';
import { toLegacyGrants } from '../principal/to-legacy-grants';
import type { BoundSshKey } from './token-store';
import type { CredentialTools, SshPublicKey } from './types';

interface LoginKey {
  readonly key: SshPublicKey;
  readonly principal: Principal;
}

export interface LoginKeys {
  readonly readLoginKey: (blob: Buffer) => LoginKey | null;
}

interface LoginKeysDeps extends Pick<CredentialTools, 'formatKeyFingerprint'> {
  readonly findBound: (blob: Buffer) => BoundSshKey | null;
  readonly file: { readonly readKey: (blob: Buffer) => SshPublicKey | null } | null;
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

      const fingerprint = deps.formatKeyFingerprint(key.blob);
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
