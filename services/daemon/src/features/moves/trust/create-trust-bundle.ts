import { match } from 'ts-pattern';
import { buildRefused, isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { Tables } from '../../../core/tables/tables';
import type { Trx } from '../../../core/tables/types';
import type { HostCheck } from '../../../core/write-imp/ask';
import type { Rows } from '../generated-tables';
import { parseTrustedIssuer } from './parse-trusted-issuer';
import { pickTrustAction } from './pick-trust-action';
import type { HostSelf, PeerRead, TrustedIssuer, WantedTrust } from './types';

export interface TrustBundle {
  // a row that holds no host key is left out
  readonly listIssuers: () => Promise<TrustedIssuer[]>;

  // The host as it is trusted now, read each time: nobody keeps the answer across a wait. Null for an
  // issuer that isn't trusted, and for a row that holds no host key.
  readonly readTrusted: (issuer: string, trx?: Trx) => Promise<TrustedIssuer | null>;

  // Trusting the same name, issuer, key and URL again returns the stored row, with its
  // `isGrantsKept` set to the wanted one.
  readonly addIssuer: (wanted: WantedTrust, by: HostCheck) => Promise<TrustedIssuer | Refused>;
  readonly removeIssuer: (name: string, by: HostCheck) => Promise<Refused | null>;

  // aborts when trust in this issuer ends
  readonly readTrustEnd: (issuer: string) => PeerRead;
}

export interface TrustDeps {
  readonly tables: Tables<Rows>;
  readonly transact: <T>(
    work: (trx: Trx, atMs: number) => Promise<T | Refused>,
  ) => Promise<T | Refused>;
  readonly readSelf: () => HostSelf;
  readonly logUnreadable: (issuer: string) => void;
}

export function createTrustBundle(deps: TrustDeps): TrustBundle {
  const tables = deps.tables;

  const peerReads = new Map<string, Set<AbortController>>();

  const listRows = (trx?: Trx) =>
    tables.select(trx).from('trusted_issuers').orderBy('name', 'asc').list();

  const endReads = (issuer: string) => {
    const active = peerReads.get(issuer) ?? [];

    peerReads.delete(issuer);

    for (const controller of active) {
      controller.abort(new Error(`trust ended for ${issuer}`));
    }
  };

  return {
    listIssuers: async () => {
      const rows = await listRows();

      return rows.flatMap((row) => {
        const issuer = parseTrustedIssuer(row);

        if (issuer === null) {
          deps.logUnreadable(row.issuer);

          return [];
        }

        return [issuer];
      });
    },
    readTrusted: async (issuer, trx) => {
      const [row] = await tables
        .select(trx)
        .from('trusted_issuers')
        .where('issuer', '=', issuer)
        .list();

      return row === undefined ? null : parseTrustedIssuer(row);
    },
    addIssuer: (wanted, by) =>
      deps.transact(async (trx, atMs) => {
        const refused = await by(trx);

        if (refused !== null) {
          return refused;
        }

        const added: TrustedIssuer = {
          issuer: wanted.key.kid,
          kind: 'host',
          name: wanted.name,
          keys: [wanted.key],
          url: wanted.url,
          isGrantsKept: wanted.isGrantsKept,
          createdAt: new Date(atMs),
        };

        const put = async (issuer: TrustedIssuer) => {
          await tables.put(trx, 'trusted_issuers', {
            issuer: issuer.issuer,
            kind: issuer.kind,
            name: issuer.name,
            keys: JSON.stringify(issuer.keys),
            url: issuer.url,
            isGrantsKept: Number(issuer.isGrantsKept),
            createdAtMs: issuer.createdAt.getTime(),
          });

          return issuer;
        };

        const rows = await listRows(trx);

        // an unreadable row has no keys, and still holds its name and issuer
        const stored = rows.map(
          (row): TrustedIssuer =>
            parseTrustedIssuer(row) ?? {
              issuer: row.issuer,
              kind: 'host',
              name: row.name,
              keys: [],
              url: row.url,
              isGrantsKept: row.isGrantsKept === 1,
              createdAt: new Date(row.createdAtMs),
            },
        );

        return match(pickTrustAction(wanted, stored, deps.readSelf()))
          .returnType<Promise<TrustedIssuer | Refused>>()
          .with({ action: 'insert' }, () => put(added))
          .with({ action: 'update' }, (choice) =>
            put({ ...choice.stored, isGrantsKept: wanted.isGrantsKept }),
          )
          .with({ action: 'unchanged' }, (choice) => Promise.resolve(choice.stored))
          .with({ action: 'self' }, () =>
            Promise.resolve(buildRefused('BAD_REQUEST', 'this host does not trust itself')),
          )
          .with({ action: 'conflict' }, (choice) =>
            Promise.resolve(buildConflict(wanted, describeConflict(choice.stored, wanted))),
          )
          .with({ action: 'key-in-use' }, (choice) => {
            const holder =
              choice.holder === null
                ? 'this host'
                : `${choice.holder.name} (${choice.holder.issuer})`;

            return Promise.resolve(
              buildConflict(
                wanted,
                `that key is the key of ${holder}, so it cannot also stand for ${wanted.key.kid}`,
              ),
            );
          })
          .exhaustive();
      }),
    removeIssuer: async (name, by) => {
      const removed = await deps.transact(async (trx) => {
        const refused = await by(trx);

        if (refused !== null) {
          return refused;
        }

        const [row] = await tables
          .select(trx)
          .from('trusted_issuers')
          .where('name', '=', name)
          .list();

        if (row === undefined) {
          return buildRefused('NOT_FOUND', `trusted host ${name} not found`, {
            kind: 'trusted host',
            name,
          });
        }

        await tables.remove(trx, 'trusted_issuers', { issuer: row.issuer });

        return row.issuer;
      });

      if (isRefused(removed)) {
        return removed;
      }

      endReads(removed);

      return null;
    },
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
  };
}

function buildConflict(wanted: WantedTrust, message: string): Refused {
  return buildRefused('CONFLICT', message, { kind: 'trusted host', name: wanted.name });
}

function describeConflict(stored: TrustedIssuer, wanted: WantedTrust): string {
  if (stored.name !== wanted.name) {
    return `${wanted.key.kid} is trusted already as ${stored.name}; untrust it first`;
  }

  const isSameKey = stored.issuer === wanted.key.kid && stored.keys[0]?.x === wanted.key.x;
  const difference = isSameKey ? 'URL' : 'key';

  return `${wanted.name} is trusted already with another ${difference}; untrust it first`;
}
