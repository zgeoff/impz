import type { BoundSshKey } from '../../identity/auth/token-store';
import { formatKeyFingerprint } from '../../imps/ssh/authorized-keys';
import type { AuthorizedKey, AuthorizedKeys } from '../../imps/ssh/authorized-keys';
import type { Caller } from '../../platform/principal/caller';
import { toLegacyGrants } from '../../platform/principal/to-legacy-grants';
import type { Principal } from '../../platform/principal/types';

interface LoginKey {
  readonly key: AuthorizedKey;
  readonly caller: Caller;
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
          caller: bound.caller,
          principal: bound.principal,
        };
      }

      const key = deps.file?.readKey(blob) ?? null;

      if (key === null) {
        return null;
      }

      const caller = buildFileCaller(key);
      const fingerprint = formatKeyFingerprint(key.blob);

      return {
        key,
        caller,
        principal: {
          id: { iss: `host:${deps.hostId}`, sub: `ssh:${fingerprint}` },
          kind: 'ssh',
          display: caller.name,
          grants: toLegacyGrants(caller),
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

function buildFileCaller(key: Readonly<AuthorizedKey>): Caller {
  const display = key.comment === '' ? key.type : key.comment;

  return {
    kind: 'ssh',
    name: `key ${display}`,
    scope: 'manage',
    imps: null,
    grantable: [],
    imageRefPrefix: null,
    tokenId: null,
    grantId: null,
    expiresAt: null,
    principal: `key:${formatKeyFingerprint(key.blob)}`,
    display,
  };
}
