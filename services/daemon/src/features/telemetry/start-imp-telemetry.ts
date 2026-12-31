import { ImpStateSchema } from '@impz/api';
import type { ImpState } from '@impz/api';
import { ROOT_CONTEXT, metrics, trace } from '@opentelemetry/api';
import type { BatchObservableCallback } from '@opentelemetry/api';
import { match } from 'ts-pattern';

const SCOPE = 'impd';

// Every attribute comes from a closed set, never an imp's name, so the series
// count stays bounded.

const SPAN_NAMES: Readonly<Partial<Record<string, string>>> = {
  booted: 'imp.boot',
  woke: 'imp.wake',
  slept: 'imp.sleep',
  restored: 'imp.restore',
};

interface ImpChange {
  readonly ev: 'ImpChanged';
  readonly at: Date;
  readonly reason: string;
  readonly imp: { readonly name: string };
  readonly detail?:
    | {
        readonly durationMs?: number | undefined;
        readonly trigger?: string | undefined;
        readonly coldBootReason?: string | undefined;
        readonly steps?: Readonly<Record<string, number>> | undefined;
      }
    | undefined;
}

type ImpEvent =
  | ImpChange
  | { readonly ev: 'GovernorDecision'; readonly decision: string }
  | { readonly ev: 'ImpAdded' | 'ImpRemoved' }
  | { readonly ev: 'CheckpointAdded' | 'CheckpointRemoved' | 'AgentExec' };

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
  readonly events: { readonly subscribe: (listener: (event: ImpEvent) => void) => () => void };
  readonly readStateCounts: () => Promise<ReadonlyMap<ImpState, number>>;
  readonly readRam: () => Promise<RamReading>;
  readonly readDiskUsedBytes: () => number;
  readonly readRebootReason: () => string | null;
  readonly subscribeResources: (listener: (uses: readonly ImpUse[]) => void) => () => void;
}

export function startImpTelemetry(deps: TelemetryDeps): () => void {
  const meter = metrics.getMeter(SCOPE);
  const tracer = trace.getTracer(SCOPE);

  const transitions = meter.createCounter('imp.lifecycle.transitions', {
    description: 'imp records created, changed or removed, by reason',
  });

  const durations = meter.createHistogram('imp.lifecycle.duration', {
    description: 'how long a boot, wake, sleep or restore took',
    unit: 'ms',
  });

  const decisions = meter.createCounter('imp.governor.decisions', {
    description: 'admissions, refusals and sleeps by the RAM governor',
  });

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

  const recordChange = (event: ImpChange): void => {
    transitions.add(1, { reason: event.reason });

    const durationMs = event.detail?.durationMs;
    const spanName = SPAN_NAMES[event.reason];

    if (durationMs === undefined || spanName === undefined) {
      return;
    }

    durations.record(durationMs, { reason: event.reason });

    const endMs = event.at.getTime();
    const startMs = endMs - durationMs;

    const span = tracer.startSpan(spanName, {
      startTime: startMs,
      attributes: {
        'imp.name': event.imp.name,
        ...(event.detail?.trigger !== undefined && { 'imp.trigger': event.detail.trigger }),
        ...(event.detail?.coldBootReason !== undefined && {
          'imp.cold_boot_reason': event.detail.coldBootReason,
        }),
      },
    });

    const parent = trace.setSpan(ROOT_CONTEXT, span);
    let stepStartMs = startMs;

    for (const [step, delayMs] of Object.entries(event.detail?.steps ?? {})) {
      tracer.startSpan(step, { startTime: stepStartMs }, parent).end(stepStartMs + delayMs);

      stepStartMs += delayMs;
    }

    span.end(endMs);
  };

  const unsubscribe = deps.events.subscribe((event) => {
    match(event)
      .with({ ev: 'ImpAdded' }, () => {
        transitions.add(1, { reason: 'created' });
      })
      .with({ ev: 'ImpRemoved' }, () => {
        transitions.add(1, { reason: 'removed' });
      })
      .with({ ev: 'ImpChanged' }, recordChange)
      .with({ ev: 'GovernorDecision' }, (governed) => {
        decisions.add(1, { decision: governed.decision });
      })
      .with({ ev: 'CheckpointAdded' }, { ev: 'CheckpointRemoved' }, { ev: 'AgentExec' }, () => {})
      .exhaustive();
  });

  const unsubscribeResources = deps.subscribeResources(handlePass);

  return () => {
    unsubscribe();
    unsubscribeResources();

    meter.removeBatchObservableCallback(readGauges, gauges);
  };
}
