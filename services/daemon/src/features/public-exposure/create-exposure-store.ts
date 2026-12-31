import { PublicAuthSchema } from '@impz/api';
import type { Left } from '../../core/definition/types';
import type { ImpID, Trx } from '../../core/tables/types';
import type { WritableImp } from '../../core/write-imp/imp';
import { exposureCopyPart } from './exposure-copy-part';
import { GENERATED_TABLES } from './generated-tables';
import type { Rows } from './generated-tables';
import type { Exposure, ExposureStoreDeps } from './types';

export function createExposureStore(deps: ExposureStoreDeps) {
  const tables = deps.openTables<Rows>(GENERATED_TABLES);

  // leaves out each imp that isn't public
  const readExposures = async (
    ids: readonly ImpID[],
    trx?: Trx,
  ): Promise<ReadonlyMap<ImpID, Exposure>> => {
    const rows = await tables.select(trx).from('exposures').whereIn('impID', ids).list();

    const exposures = new Map<ImpID, Exposure>();

    for (const row of rows) {
      const exposure = parseExposure(row);

      if (exposure !== null) {
        exposures.set(row.impID, exposure);
      }
    }

    return exposures;
  };

  const readExposure = async (id: ImpID, trx?: Trx): Promise<Exposure | null> => {
    const exposures = await readExposures([id], trx);

    return exposures.get(id) ?? null;
  };

  return {
    readExposure,
    readExposures,

    // null takes the imp off the internet
    writeExposure: async (trx: Trx, imp: WritableImp, next: Exposure | null): Promise<void> => {
      await tables.removeFor(trx, imp, 'exposures', {});

      if (next !== null) {
        await tables.putFor(trx, imp, 'exposures', {
          auth: next.auth,
          user: next.user,
          hash: next.hash,
        });
      }
    },

    // a move has no place for the exposure, so a public imp stays
    mayMove: async (id: ImpID, trx: Trx): Promise<boolean> => {
      const exposure = await readExposure(id, trx);

      return exposureCopyPart.pick('same', exposure).kind !== 'refuse';
    },

    // what the answer of a fork or a restore says it left behind
    readLeft: async (path: 'twin' | 'kept', id: ImpID, trx?: Trx): Promise<readonly Left[]> => {
      const exposure = await readExposure(id, trx);

      return exposureCopyPart.pick(path, exposure).kind === 'drop'
        ? [
            {
              what: exposureCopyPart.name,
              why: path === 'twin' ? 'A fork starts private.' : 'A restored imp starts private.',
            },
          ]
        : [];
    },
  };
}

export type ExposureStore = ReturnType<typeof createExposureStore>;

// A row that contradicts itself puts no imp on the internet: impd did not write it, and can't know
// whether the owner asked for a credential.
function parseExposure(row: Readonly<Rows['perImp']['exposures']>): Exposure | null {
  const auth = PublicAuthSchema.safeParse(row.auth);

  if (!auth.success) {
    return null;
  }

  const hasHash = row.hash !== null;
  const hasUser = row.user !== null;

  if (hasHash !== (auth.data !== 'none') || hasUser !== (auth.data === 'basic')) {
    return null;
  }

  return { auth: auth.data, user: row.user, hash: row.hash };
}
