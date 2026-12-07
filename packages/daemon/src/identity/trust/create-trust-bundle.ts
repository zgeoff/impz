import type { HostKey } from '@impz/api';
import {
  listTrustedIssuers,
  removeTrustedIssuer,
  writeTrustedIssuer,
} from '../../platform/db/list-trusted-issuers';
import type { TrustedIssuerRecord } from '../../platform/db/list-trusted-issuers';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { LiveGuard } from '../../platform/db/types';
import {
  buildConflictError,
  buildNotFoundError,
} from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { pickTrustAction } from './pick-trust-action';
import type { WantedTrust } from './pick-trust-action';

// This host's own key: its issuer is the `kid` of the key document.
interface HostKeyIdentity {
  readonly issuer: string;
  readonly key: HostKey;
}

export interface TrustBundle {
  readonly self: HostKeyIdentity;
  readonly listIssuers: () => Promise<TrustedIssuerRecord[]>;

  // Trusting the same name, issuer and key again returns the stored row and changes nothing.
  readonly addIssuer: (
    wanted: Readonly<WantedTrust>,
    guard?: LiveGuard,
  ) => Promise<TrustedIssuerRecord>;

  readonly removeIssuer: (name: string, guard?: LiveGuard) => Promise<void>;
}

interface TrustBundleDeps {
  readonly db: ImpDatabase;
  readonly self: HostKeyIdentity;
  readonly now: () => number;
}

export function createTrustBundle(deps: Readonly<TrustBundleDeps>): TrustBundle {
  return {
    self: deps.self,
    listIssuers: () => listTrustedIssuers(deps.db),
    addIssuer: async (wanted, guard) => {
      const record: TrustedIssuerRecord = {
        issuer: wanted.key.kid,
        kind: 'host',
        name: wanted.name,
        keys: [wanted.key],
        createdAt: new Date(deps.now()),
      };

      const choice = await writeTrustedIssuer(
        deps.db,
        record,
        (stored) => pickTrustAction(wanted, stored, deps.self.issuer),
        guard,
      );

      if (choice.action === 'self') {
        throw new ImpdError('BAD_REQUEST', { message: 'this host does not trust itself' });
      }

      if (choice.action === 'conflict') {
        const message =
          choice.stored.name === wanted.name
            ? `${wanted.name} is trusted already with another key; untrust it first`
            : `${wanted.key.kid} is trusted already as ${choice.stored.name}; untrust it first`;

        throw buildConflictError('trusted host', wanted.name, message);
      }

      return choice.action === 'unchanged' ? choice.stored : record;
    },
    removeIssuer: async (name, guard) => {
      if (!(await removeTrustedIssuer(deps.db, name, guard))) {
        throw buildNotFoundError('trusted host', name);
      }
    },
  };
}
