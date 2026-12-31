import { ImpStateSchema } from '@impz/api';
import type { ImpState } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { metrics } from '@opentelemetry/api';
import type { BatchObservableCallback, MetricOptions, ObservableGauge } from '@opentelemetry/api';
import { toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { ApiPart, Gauge } from '../../api/types';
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

interface ImpDisks {
  readonly byImp: ReadonlyMap<string, { readonly bytes: number }>;
}

export interface MetricsDeps {
  readonly imps: {
    readonly listImps: (which: 'all') => Promise<readonly { readonly state: ImpState }[]>;
  };
  readonly readRam: () => Promise<RamReading>;

  // "imps" is null until impd has looked at a disk
  readonly readDiskUse: () => Promise<{ readonly imps: ImpDisks | null }>;
  readonly listParts: () => readonly Pick<ApiPart, 'name' | 'listGauges'>[];
  readonly subscribeResources: (listener: (uses: readonly ImpUse[]) => void) => () => void;
  readonly logFailure: (error: unknown) => void;
}

export function startMetrics(deps: MetricsDeps): () => void {
  const meter = metrics.getMeter(METER_SCOPE);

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

  const sources = [
    ...listOwnSources(deps, () => lastPass.cores),
    ...listPartSources(deps.listParts()),
  ];

  requireOneSourceEach(sources);

  // The SDK gives each callback a deadline of its own, so a slow source holds back no other.
  const observed = sources.map((source) => {
    const gauges = new Map(
      Object.entries(source.metrics).map(([metric, options]) => [
        metric,
        meter.createObservableGauge(metric, options),
      ]),
    );

    const observe: BatchObservableCallback = async (result) => {
      const read = await toSettledResult(readPoints(source, gauges));

      if (read.status === 'rejected') {
        deps.logFailure(new Error(`no gauges of ${source.name}: ${getErrorMessage(read.reason)}`));

        return;
      }

      for (const point of read.value) {
        result.observe(point.instrument, point.gauge.value, point.gauge.labels);
      }
    };

    return { observe, instruments: [...gauges.values()] };
  });

  for (const each of observed) {
    meter.addBatchObservableCallback(each.observe, each.instruments);
  }

  const unsubscribeResources = deps.subscribeResources(handlePass);

  return () => {
    unsubscribeResources();

    for (const each of observed) {
      meter.removeBatchObservableCallback(each.observe, each.instruments);
    }
  };
}

interface GaugeSource {
  readonly name: string;
  readonly metrics: Readonly<Record<string, MetricOptions>>;
  readonly read: () => readonly Gauge[] | Promise<readonly Gauge[]>;
}

function listOwnSources(deps: MetricsDeps, readCores: () => number): GaugeSource[] {
  return [
    {
      name: 'imps',
      metrics: { 'imp.imps': { description: 'imps by state' } },
      read: async () => {
        const imps = await deps.imps.listImps('all');

        return countStates(imps);
      },
    },
    {
      name: 'ram',
      metrics: {
        'imp.ram.used': {
          description: 'RAM the awake imps own, as the governor measures it',
          unit: 'MiBy',
        },
        'imp.ram.budget': {
          description: 'the RAM budget the governor keeps the imps under',
          unit: 'MiBy',
        },
      },
      read: async () => {
        const ram = await deps.readRam();

        return toRamGauges(ram);
      },
    },
    {
      name: 'disk',
      metrics: {
        'imp.disk.used': {
          description: 'disk the imps take on their own, together, as of the last usage pass',
          unit: 'By',
        },
      },
      read: async () => {
        const use = await deps.readDiskUse();

        return toDiskGauges(use);
      },
    },
    {
      name: 'cpu',
      metrics: {
        'imp.cpu.usage': {
          description: 'cores the running imps used over the last sample, together',
        },
      },
      read: () => [{ metric: 'imp.cpu.usage', value: readCores(), labels: {} }],
    },
  ];
}

function countStates(imps: readonly { readonly state: ImpState }[]): Gauge[] {
  return ImpStateSchema.options.map((state) => ({
    metric: 'imp.imps',
    value: imps.filter((imp) => imp.state === state).length,
    labels: { state },
  }));
}

function toRamGauges(ram: RamReading): Gauge[] {
  return [
    { metric: 'imp.ram.used', value: ram.usedMib, labels: {} },
    { metric: 'imp.ram.budget', value: ram.budgetMib, labels: {} },
  ];
}

function toDiskGauges(use: Readonly<{ imps: ImpDisks | null }>): Gauge[] {
  if (use.imps === null) {
    return [];
  }

  const bytes = [...use.imps.byImp.values()].reduce((sum, disk) => sum + disk.bytes, 0);

  return [{ metric: 'imp.disk.used', value: bytes, labels: {} }];
}

function listPartSources(parts: ReturnType<MetricsDeps['listParts']>): GaugeSource[] {
  return parts.flatMap((part) => {
    const read = part.listGauges;

    if (read === undefined) {
      return [];
    }

    const metricNames = new Set(read().map((gauge) => gauge.metric));

    return [
      {
        name: part.name,
        metrics: Object.fromEntries([...metricNames].map((metric) => [metric, {}])),
        read,
      },
    ];
  });
}

function requireOneSourceEach(sources: readonly GaugeSource[]): void {
  const given = new Set<string>();

  for (const source of sources) {
    for (const metric of Object.keys(source.metrics)) {
      invariant(!given.has(metric), `${source.name} gives the metric ${metric} a second time`);

      given.add(metric);
    }
  }
}

async function readPoints(
  source: GaugeSource,
  gauges: ReadonlyMap<string, ObservableGauge>,
): Promise<{ readonly instrument: ObservableGauge; readonly gauge: Gauge }[]> {
  const read = await source.read();

  return read.map((gauge) => {
    const instrument = gauges.get(gauge.metric);

    invariant(instrument, `${source.name} gave no ${gauge.metric} at the start`);

    return { instrument, gauge };
  });
}
