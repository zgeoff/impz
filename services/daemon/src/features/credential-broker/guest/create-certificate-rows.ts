import { toTagged } from '@zgeoff/std';
import { isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { ImpID } from '../../../core/tables/types';
import type { ImpWriter } from '../../../core/write-imp/imp-writer';
import type { BrokerTables } from '../audit/types';

interface CertificateRowDeps {
  readonly storage: BrokerTables;
  readonly imps: Pick<ImpWriter, 'writeImp'>;

  // of this host's own authority
  readonly certificate: string;
}

export interface CertificateRows {
  // whether this host's certificate is the last one put in a guest of the imp
  readonly probe: (impID: string) => Promise<boolean>;

  // writes nothing when the row holds this certificate already; a claimed imp refuses the row
  readonly write: (impID: string) => Promise<Refused | null>;
}

export function createCertificateRows(deps: CertificateRowDeps): CertificateRows {
  const tables = deps.storage.tables;

  const probe = async (impID: string): Promise<boolean> => {
    const rows = await tables
      .select()
      .from('broker_trust')
      .where('impID', '=', toTagged<ImpID>(impID))
      .list();

    return rows[0]?.certificate === deps.certificate;
  };

  return {
    probe,
    write: async (impID) => {
      const isCurrent = await probe(impID);

      if (isCurrent) {
        return null;
      }

      return deps.storage.transact(async (trx) => {
        const imp = await deps.imps.writeImp(trx, { id: toTagged<ImpID>(impID), by: 'impd' }, {});

        if (isRefused(imp)) {
          return imp;
        }

        await tables.putFor(trx, imp, 'broker_trust', { certificate: deps.certificate });

        return null;
      });
    },
  };
}
