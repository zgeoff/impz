import { toImpAttributes } from '../core/write-imp/to-imp-attributes';
import { listImps, readImpById } from '../platform/db/list-imps';
import type { ImpRecord } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import { isInventoryBuilder } from '../platform/db/to-imp-claim';
import type { PolicyGuest, PolicyGuests } from '../services/network-policy/types';

// Tells the network policy which guests are here and where each sits on the host's network.
export function createPolicyGuests(db: ImpDatabase): PolicyGuests {
  return {
    listGuests: async () => {
      const imps = await listImps(db);

      return imps.map((imp) => toPolicyGuest(imp));
    },
    readGuest: async (impID) => {
      const imp = await readImpById(db, impID);

      return imp === undefined ? undefined : toPolicyGuest(imp);
    },
  };
}

function toPolicyGuest(imp: ImpRecord): PolicyGuest {
  return {
    ...toImpAttributes(imp),
    slot: imp.slot,
    guestIp: imp.ip,
    isHidden: imp.claim?.isHidden === true,
    isBuilder: isInventoryBuilder(imp),
  };
}
