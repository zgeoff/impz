import type { BrokerService } from '../network/broker/broker-service';
import type { EgressService } from '../network/egress/egress-service';
import type { WakeProxy } from '../network/proxy/wake-proxy';
import type { TailnetNames } from '../network/tailnet-names/tailnet-names';
import type { ImpEventLog } from '../platform/db/create-imp-event-log';
import { isHostLabelChange } from '../platform/db/is-host-label-change';
import { isImpSetChange } from '../platform/db/is-imp-set-change';
import type { DiskUsageCache } from '../vm/storage/disk-usage-cache';
import { isUsageChange } from '../vm/storage/is-usage-change';
import type { WriteWork } from './create-write-work';

interface FollowDeps {
  readonly log: Pick<ImpEventLog, 'subscribe'>;
  readonly writeWork: WriteWork;
  readonly diskUsage: Pick<DiskUsageCache, 'requestRefresh'>;
  readonly proxyHolder: { readonly proxy: Pick<WakeProxy, 'syncListeners' | 'closeImp'> | null };
  readonly namesHolder: { readonly names: Pick<TailnetNames, 'trySync'> | null };
  readonly egress: Pick<EgressService, 'refreshTable'>;
  readonly broker: Pick<BrokerService, 'applyGrants'>;
}

// Brings each part of impd that follows the imps' rows up to date after a write, and returns the
// call that stops following.
export function followDbWrites(deps: Readonly<FollowDeps>): () => void {
  return deps.log.subscribe((event) => {
    if (isUsageChange(event)) {
      deps.diskUsage.requestRefresh();
    }

    // before the sync that serves the imp's new host label, so a move that a sync never sees, such
    // as a move out and back, still ends the connections made through the old one
    if (isHostLabelChange(event)) {
      deps.writeWork.run(deps.proxyHolder.proxy?.closeImp(event.imp.id));
    }

    if (isImpSetChange(event)) {
      deps.writeWork.run(deps.proxyHolder.proxy?.syncListeners());

      // the grants keep a connection by its imp, host and lease, none of which a new label changes
      if (!isHostLabelChange(event)) {
        deps.writeWork.run(deps.broker.applyGrants());
      }

      deps.writeWork.run(deps.namesHolder.names?.trySync());
    }

    if (isHostLabelChange(event)) {
      deps.writeWork.run(deps.egress.refreshTable());
    }
  });
}
