import type { HostKey } from '@impz/api';
import {
  listTrustedIssuers,
  readTrustedIssuer,
  removeTrustedIssuer,
  writeTrustedIssuer,
} from '../../../platform/db/list-trusted-issuers';
import type { TrustedIssuerRecord } from '../../../platform/db/list-trusted-issuers';
import type { ImpDatabase, ImpQueries } from '../../../platform/db/open-database';
import type { LiveGuard } from '../../../platform/db/types';
import {
  buildConflictError,
  buildNotFoundError,
} from '../../../platform/errors/build-not-found-error';
import { ImpdError } from '../../../platform/errors/impd-error';
import { pickTrustAction } from './pick-trust-action';
import type { WantedTrust } from './pick-trust-action';
import type { PeerRead } from './types';

// This host's own key: its issuer is the `kid` of the key document.
interface HostKeyIdentity {
  readonly issuer: string;
  readonly key: HostKey;
}

export interface TrustBundle {
  readonly self: HostKeyIdentity;

  // signs with this host's key, which nothing else holds
  readonly sign: (bytes: Uint8Array) => Uint8Array;
  readonly listIssuers: () => Promise<TrustedIssuerRecord[]>;

  // reads the issuer's row at each call, from `queries` when a transaction passes its own
  readonly readIssuer: (
    issuer: string,
    queries?: ImpQueries,
  ) => Promise<TrustedIssuerRecord | null>;

  // Trusting the same name, issuer, key and URL again returns the stored row, with its
  // `isGrantsKept` set to the wanted one.
  readonly addIssuer: (
    wanted: Readonly<WantedTrust>,
    guard?: LiveGuard,
  ) => Promise<TrustedIssuerRecord>;

  readonly readTrustEnd: (issuer: string) => PeerRead;
  readonly removeIssuer: (name: string, guard?: LiveGuard) => Promise<void>;
}

interface TrustBundleDeps {
  readonly db: ImpDatabase;
  readonly self: HostKeyIdentity;
  readonly sign: (bytes: Uint8Array) => Uint8Array;
  readonly now: () => number;
}

export function createTrustBundle(deps: Readonly<TrustBundleDeps>): TrustBundle {
  const peerReads = new Map<string, Set<AbortController>>();

  return {
    self: deps.self,
    sign: deps.sign,
    listIssuers: () => listTrustedIssuers(deps.db),
    readIssuer: (issuer, queries = deps.db) => readTrustedIssuer(queries, issuer),
    readTrustEnd: (issuer) => {
      const controller = new AbortController();

      const active = peerReads.get(issuer) ?? new Set<AbortController>();

      active.add(controller);
      peerReads.set(issuer, active);

      return {
        signal: controller.signal,
        end: () => {
          active.delete(controller);

          if (active.size === 0 && peerReads.get(issuer) === active) {
            peerReads.delete(issuer);
          }
        },
      };
    },
    addIssuer: async (wanted, guard) => {
      const record: TrustedIssuerRecord = {
        issuer: wanted.key.kid,
        kind: 'host',
        name: wanted.name,
        keys: [wanted.key],
        url: wanted.url,
        isGrantsKept: wanted.isGrantsKept,
        createdAt: new Date(deps.now()),
      };

      const choice = await writeTrustedIssuer(
        deps.db,
        record,
        (stored) =>
          pickTrustAction(wanted, stored, {
            issuer: deps.self.issuer,
            keyX: deps.self.key.x,
          }),
        guard,
      );

      if (choice.action === 'self') {
        throw new ImpdError('BAD_REQUEST', { message: 'this host does not trust itself' });
      }

      if (choice.action === 'conflict') {
        const message =
          choice.stored.name === wanted.name
            ? `${wanted.name} is trusted already with another ${describeDifference(choice.stored, wanted)}; untrust it first`
            : `${wanted.key.kid} is trusted already as ${choice.stored.name}; untrust it first`;

        throw buildConflictError('trusted host', wanted.name, message);
      }

      if (choice.action === 'key-in-use') {
        const holder =
          choice.holder === null ? 'this host' : `${choice.holder.name} (${choice.holder.issuer})`;

        throw buildConflictError(
          'trusted host',
          wanted.name,
          `that key is the key of ${holder}, so it cannot also stand for ${wanted.key.kid}`,
        );
      }

      return choice.action === 'unchanged' ? choice.stored : record;
    },
    removeIssuer: async (name, guard) => {
      const issuer = await removeTrustedIssuer(deps.db, name, guard);

      if (issuer === null) {
        throw buildNotFoundError('trusted host', name);
      }

      const active = peerReads.get(issuer);

      if (active !== undefined) {
        peerReads.delete(issuer);

        for (const controller of active) {
          controller.abort(new Error(`trust ended for ${issuer}`));
        }
      }
    },
  };
}

function describeDifference(
  stored: Readonly<TrustedIssuerRecord>,
  wanted: Readonly<WantedTrust>,
): string {
  const isSameKey = stored.issuer === wanted.key.kid && stored.keys[0]?.x === wanted.key.x;

  return isSameKey ? 'URL' : 'key';
}
