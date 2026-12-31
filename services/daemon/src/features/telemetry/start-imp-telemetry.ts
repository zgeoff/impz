import { ImpStateSchema } from '@impz/api';
import type { ImpState } from '@impz/api';
import { metrics } from '@opentelemetry/api';
import type { BatchObservableCallback } from '@opentelemetry/api';
import { METER_SCOPE } from './constants';

// what one running imp used since the last look at it
interface ImpUse {
  readonly intervalMs: number;
  readonly cpuPercent: number;
  readonly throttledUsec: number;
  readonly netRxBytes: number;
  readonly netTxBytes: number;
}

interface RamReading {
  readonly usedMib: number;
  readonly budgetMib: number;
}

interface TelemetryDeps {
  readonly readStateCounts: () => Promise<ReadonlyMap<ImpState, number>>;
  readonly readRam: () => Promise<RamReading>;
  readonly readDiskUsedBytes: () => number;
  readonly readRebootReason: () => string | null;
  readonly subscribeResources: (listener: (uses: readonly ImpUse[]) => void) => () => void;
}

export function startImpTelemetry(deps: TelemetryDeps): () => void {
  const meter = metrics.getMeter(METER_SCOPE);

  const states = meter.createObservableGauge('imp.imps', {
    description: 'imps by state',
  });

  const ramUsed = meter.createObservableGauge('imp.ram.used', {
    description: 'RAM the awake imps own, as the governor measures it',
    unit: 'MiBy',
  });

  const ramBudget = meter.createObservableGauge('imp.ram.budget', {
    description: 'the RAM budget the governor keeps the imps under',
    unit: 'MiBy',
  });

  const diskUsed = meter.createObservableGauge('imp.disk.used', {
    description: 'disk the imps take on their own, together, as of the last usage pass',
    unit: 'By',
  });

  const cpuUsage = meter.createObservableGauge('imp.cpu.usage', {
    description: 'cores the running imps used over the last sample, together',
  });

  const rebootNeeded = meter.createObservableGauge('imp.host.reboot_needed', {
    description: 'whether the host needs a reboot: 1 after a kernel oops, until the reboot',
  });

  const cpuThrottled = meter.createCounter('imp.cpu.throttled', {
    description: 'time CPU limits held imps back',
    unit: 's',
  });

  const cpuUtilization = meter.createHistogram('imp.cpu.utilization', {
    description: "each running imp's CPU over a sample, in percent of one core",
    unit: '%',
  });

  const networkIo = meter.createCounter('imp.network.io', {
    description: "bytes through the imps' network, as the guests see it",
    unit: 'By',
  });

  const awakeTime = meter.createCounter('imp.awake.time', {
    description: 'time imps spent running, together',
    unit: 's',
  });

  const lastPass = { cores: 0 };

  const handlePass = (uses: readonly ImpUse[]): void => {
    let cores = 0;

    for (const use of uses) {
      cores += use.cpuPercent / 100;

      cpuUtilization.record(use.cpuPercent);
      cpuThrottled.add(use.throttledUsec / 1_000_000);
      networkIo.add(use.netRxBytes, { direction: 'rx' });
      networkIo.add(use.netTxBytes, { direction: 'tx' });
      awakeTime.add(use.intervalMs / 1000);
    }

    lastPass.cores = cores;
  };

  const readGauges: BatchObservableCallback = async (result) => {
    const [counts, ram] = await Promise.all([deps.readStateCounts(), deps.readRam()]);

    for (const state of ImpStateSchema.options) {
      result.observe(states, counts.get(state) ?? 0, { state });
    }

    result.observe(ramUsed, ram.usedMib);
    result.observe(ramBudget, ram.budgetMib);
    result.observe(cpuUsage, lastPass.cores);
    result.observe(diskUsed, deps.readDiskUsedBytes());

    const needsReboot = deps.readRebootReason() === null ? 0 : 1;

    result.observe(rebootNeeded, needsReboot);
  };

  const gauges = [states, ramUsed, ramBudget, cpuUsage, diskUsed, rebootNeeded];

  meter.addBatchObservableCallback(readGauges, gauges);

  const unsubscribeResources = deps.subscribeResources(handlePass);

  return () => {
    unsubscribeResources();

    meter.removeBatchObservableCallback(readGauges, gauges);
  };
}
