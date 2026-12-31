import type { ImpDatabase } from '../platform/db/open-database';
import { readImpsByLabel } from '../platform/db/read-imps-by-label';
import { listPublicImpNames, readPublicImp } from '../platform/db/read-public-imp';
import { readServiceByLabel } from '../platform/db/read-service-by-label';

export function createHttpsDatabaseBindings(db: ImpDatabase) {
  return {
    readImps: (label: string) => readImpsByLabel(db, label),
    readService: (label: string) => readServiceByLabel(db, label),
    readPublicImp: (label: string) => readPublicImp(db, label),
    listPublicImps: () => listPublicImpNames(db),
    followPublicRemoval: (onRemove: () => void) =>
      db.log.subscribe((event) => {
        if (event.ev === 'ImpRemoved' && event.imp.publicAuth !== null) {
          onRemove();
        }
      }),
  };
}
