import type { FeaturePoints } from '../../imps/imps/feature-points';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';
import { isRefused } from '../is-refused';
import type { Core, Feature, Imp, Rows, ShowImp } from '../types';
import type { Transactions } from './create-transactions';
import { requireAllowed } from './require-allowed';
import { toCoreImp } from './to-core-imp';

interface FeatureLinkParts {
  readonly core: Pick<Core, 'imps' | 'transact'> & Pick<Transactions, 'runTurn'>;
  readonly features: readonly Feature[];
}

interface FeatureLink {
  readonly points: FeaturePoints;
  readonly attach: (parts: FeatureLinkParts) => void;
}

// The imp service takes the points when it is built, and the features need that service, so they
// attach once both exist. Before that no feature takes part.
export function createFeatureLink(db: ImpDatabase): FeatureLink {
  const holder: { parts: FeatureLinkParts | null } = { parts: null };

  const writeRows = async (parts: FeatureLinkParts, imp: Imp, rows: readonly Rows[]) => {
    const written = await parts.core.transact(async (trx) => {
      const writable = await parts.core.imps.writeImp(trx, { id: imp.id, by: 'impd' }, {});

      if (isRefused(writable)) {
        return writable;
      }

      for (const write of rows) {
        await write(trx, writable);
      }

      return null;
    });

    requireAllowed(written);
  };

  return {
    attach: (parts) => {
      holder.parts = parts;
    },
    points: {
      askStop: async (record, stop) => {
        const parts = holder.parts;

        if (parts === null) {
          return (stopped) => Promise.resolve(stopped);
        }

        const imp = toCoreImp(record);
        const rows: Rows[] = [];

        for (const feature of parts.features) {
          const ask = feature.hooks?.beforeStop;
          const answer = ask === undefined ? null : await parts.core.runTurn(() => ask(imp, stop));
          const allowed = requireAllowed(answer);

          if (allowed !== null) {
            rows.push(allowed);
          }
        }

        return async (stopped) => {
          if (rows.length === 0) {
            return stopped;
          }

          await writeRows(parts, imp, rows);

          const written = await readImpById(db, stopped.id);

          return requireRecord(written, stopped);
        };
      },
      readViews: async (ids) => {
        const views = await Promise.all(
          (holder.parts?.features ?? []).map(
            (feature) => feature.readView?.(ids) ?? Promise.resolve(undefined),
          ),
        );

        const shows = views.filter((show): show is ShowImp => show !== undefined);

        return (imp, caller) =>
          shows.reduce<ReturnType<ShowImp>>(
            (shown, show) => Object.assign(shown, show(imp, caller)),
            {},
          );
      },
      readLeftBehind: async (id) => {
        const left = await Promise.all(
          (holder.parts?.features ?? []).map(
            (feature) => feature.readLeftBehind?.(id) ?? Promise.resolve(null),
          ),
        );

        return left.filter((each) => each !== null);
      },
    },
  };
}

function requireRecord(found: ImpRecord | undefined, asked: ImpRecord): ImpRecord {
  if (found === undefined) {
    throw buildNotFoundError('imp', asked.name);
  }

  return found;
}
