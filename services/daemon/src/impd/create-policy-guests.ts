import { listStoredImps, readStoredImp } from '../core/write-imp/read-stored-imp';
import type { StoredImp } from '../core/write-imp/stored-imp';
import { toImpAttributes } from '../core/write-imp/to-imp-attributes';
import type { ImpDatabase } from '../platform/db/open-database';
import type { PolicyGuest, PolicyGuests } from '../services/network-policy/types';

// Tells the network policy which guests are here and where each sits on the host's network.
export function createPolicyGuests(db: ImpDatabase): PolicyGuests {
  return {
    listGuests: async () => {
      const imps = await listStoredImps(db);

      return imps.map((imp) => toPolicyGuest(imp));
    },
    readGuest: async (impID) => {
      const imp = await readStoredImp(db, impID);

      return imp === undefined ? undefined : toPolicyGuest(imp);
    },
  };
}

function toPolicyGuest(imp: StoredImp): PolicyGuest {
  return {
    ...toImpAttributes(imp),
    slot: imp.slot,
    guestIp: imp.ip,
    isHidden: imp.claim?.isHidden === true,
    isBuilder: imp.isBuilder,
  };
}
