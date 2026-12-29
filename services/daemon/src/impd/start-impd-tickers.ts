import type { Config } from '../config';
import { ENFORCE_INTERVAL_MS } from '../core/host-memory/ram-governor';
import type { RamGovernor } from '../core/host-memory/ram-governor';
import type { BackupService } from '../imp-ops/backup/backup-service';
import type { IdleLoop } from '../imp-ops/idle/idle-loop';
import type { Imps } from '../imps/imps/imp-service';
import type { BrokerService } from '../network/broker/broker-service';
import type { WakeProxy } from '../network/proxy/wake-proxy';
import type { TailnetNames } from '../network/tailnet-names/tailnet-names';
import { startTicker } from '../platform/process/ticker';
import type { Ticker, TickerTimer } from '../platform/process/ticker';
import type { MemoryController } from '../vm/memory/memory-controller';
import type { DiskUsageCache } from '../vm/storage/disk-usage-cache';
import type { ImpdServices } from './create-impd-services';

export interface ImpdTickerParts {
  readonly idle: Pick<IdleLoop, 'runCheck'>;
  readonly oauth: { readonly removeExpired: () => Promise<void> };
  readonly governor: Pick<RamGovernor, 'enforce'>;
  readonly imps: Pick<Imps, 'sampleResources' | 'sweepSessionLogs' | 'retryPausedVms'>;
  readonly memory: Pick<MemoryController, 'runTick'>;
  readonly proxy: Pick<WakeProxy, 'syncListeners'>;
  readonly tailnetNames: Pick<TailnetNames, 'runSync'> | null;
  readonly broker: Pick<BrokerService, 'applyGrants'>;
  readonly services: Pick<ImpdServices, 'gc' | 'vmLogs'>;
  readonly storage: {
    readonly diskUsage: Pick<DiskUsageCache, 'runPass' | 'requestRefresh'>;
    readonly images: { readonly runImageEviction: () => Promise<void> };
    readonly retryImagePublicationCleanup: () => Promise<void>;
  };
  readonly backups: Pick<BackupService, 'runScheduled'> | null;
}

export function startImpdTickers(
  config: Config,
  parts: Readonly<ImpdTickerParts>,
  options: Readonly<{ timer?: TickerTimer; onStart: (ticker: Ticker) => void }>,
): void {
  const start = (label: string, intervalMs: number, task: () => Promise<void>): void => {
    const ticker = startTicker({ label, intervalMs, task, timer: options.timer });

    options.onStart(ticker);
  };

  start('idle', 2000, parts.idle.runCheck);
  start('oauth-expiry', 3_600_000, parts.oauth.removeExpired);

  start('governor', ENFORCE_INTERVAL_MS, async () => {
    await parts.governor.enforce();
    await parts.imps.retryPausedVms();
  });

  start('resources', 5000, parts.imps.sampleResources);
  start('session-logs', 60_000, parts.imps.sweepSessionLogs);
  start('memory', 500, parts.memory.runTick);
  start('proxy', 30_000, parts.proxy.syncListeners);

  if (parts.tailnetNames !== null) {
    start('tailnet-names', 600_000, parts.tailnetNames.runSync);
  }

  start('broker', 60_000, parts.broker.applyGrants);
  start('vm-logs', 10_000, parts.services.vmLogs.trim);
  start('gc', 3_600_000, parts.services.gc.runScheduled);

  // a pass runs FIEMAP over every file on XFS, so it runs rarely
  start('disk-usage', 300_000, parts.storage.diskUsage.runPass);
  start('image-publication-cleanup', 60_000, parts.storage.retryImagePublicationCleanup);

  // a guest that writes to its disk calls nothing in impd, so only a timer sees that growth
  if (config.imageEviction !== null) {
    start('image-eviction', 60_000, parts.storage.images.runImageEviction);
  }

  if (parts.backups !== null) {
    start(
      'backup',

      // a run falls due by the time since the last one, so a short tick keeps a restart
      // from putting it off by a whole interval
      Math.min(config.backup?.intervalS ?? 0, 300) * 1000,
      parts.backups.runScheduled,
    );
  }

  parts.storage.diskUsage.requestRefresh();
}
