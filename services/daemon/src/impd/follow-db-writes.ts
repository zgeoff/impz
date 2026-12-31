import type { BackgroundWork } from '@zgeoff/std';
import type { ImpEventLog } from '../platform/db/create-imp-event-log';
import { isHostLabelChange } from '../platform/db/is-host-label-change';
import { isImpSetChange } from '../platform/db/is-imp-set-change';
import type { EgressService } from '../services/network-policy/egress-service';
import type { Grants } from '../services/secrets-and-grants/grants/types';
import type { DiskUsageCache } from '../vm/storage/disk-usage-cache';
import { isUsageChange } from '../vm/storage/is-usage-change';

interface FollowDeps {
  readonly log: Pick<ImpEventLog, 'subscribe'>;
  readonly writeWork: Pick<BackgroundWork, 'run'>;
  readonly diskUsage: Pick<DiskUsageCache, 'requestRefresh'>;
  readonly egress: Pick<EgressService, 'refreshTable'>;
  readonly secrets: Pick<Grants, 'applyGrants'>;
}

// Brings each part of impd that follows the imps' rows up to date after a write, and returns the
// call that stops following.
export function followDbWrites(deps: Readonly<FollowDeps>): () => void {
  return deps.log.subscribe((event) => {
    if (isUsageChange(event)) {
      deps.diskUsage.requestRefresh();
    }

    // the grants keep a connection by its imp, host and lease, none of which a new label changes
    if (isImpSetChange(event) && !isHostLabelChange(event)) {
      deps.writeWork.run('apply the grants', () => deps.secrets.applyGrants());
    }

    // an imp that never booted holds no lease, so its removal frees no slot that would take its
    // rules out
    if (isHostLabelChange(event) || event.ev === 'ImpRemoved') {
      deps.writeWork.run('refresh the egress table', () => deps.egress.refreshTable());
    }
  });
}
