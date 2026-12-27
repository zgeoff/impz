import type { GuestNetBytes } from '../../host-net/net/read-guest-net-bytes';
import type { ResourceDelta } from '../../platform/telemetry/resource-delta';
import type { HostResources, VmMemory } from '../../vm/host/host-resources';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';

// /proc/<pid>/stat counts CPU time in USER_HZ ticks, hundredths of a second.
const USEC_PER_TICK = 10_000;

interface ResourceSample {
  readonly measuredAt: Date;
  readonly since: Date;
  readonly cpuPercent?: number;
  readonly cpuThrottledMs: number;
  readonly netRxBytes: number;
  readonly netTxBytes: number;
  readonly ramMib: number | null;
  readonly rssMib: number | null;
}

interface SampledVm {
  readonly impId: string;
  readonly handle: VmHandle;
  readonly tap: string | null;
}

interface SamplerReaders {
  readonly now: () => number;

  readonly host: Pick<
    HostResources,
    'cgroups' | 'readCpuTicks' | 'readVmMemory' | 'threads' | 'readUsage'
  >;

  readonly readNetBytes: (tap: string) => GuestNetBytes | null;
}

interface Counters {
  readonly cpuUsec: number;
  readonly throttledUsec: number;
  readonly rx: number;
  readonly tx: number;
}

interface Reading {
  readonly source: 'cgroup' | 'ticks';
  readonly cpuUsec: number;
  readonly throttledUsec: number;
  readonly network: GuestNetBytes | null;
}

interface Tracked {
  readonly sequence: number;
  readonly vmId: string;
  readonly since: number;
  readonly last: Reading | null;
  readonly seenAt: number | null;
  readonly lastAt: number;
  readonly totals: Counters;
  readonly sample: ResourceSample;

  // A thread that an oops killed leaves the task list before the process dies,
  // so the set keeps every thread seen at any look.
  readonly threadIds: ReadonlySet<number>;
}

const ZERO: Counters = { cpuUsec: 0, throttledUsec: 0, rx: 0, tx: 0 };

export interface ResourceSampler {
  readonly readVmUsage: (vm: SampledVm) => Promise<ResourceDelta | null>;

  readonly startCounting: (vm: SampledVm) => Promise<void>;

  readonly readSample: (vm: SampledVm) => Promise<ResourceSample>;

  readonly readLastSeenAt: (impId: string) => Date | null;

  readonly listThreadOwners: (threadId: number) => readonly string[];

  readonly keepOnly: (impIds: ReadonlySet<string>) => void;
}

export function createResourceSampler(readers: SamplerReaders): ResourceSampler {
  let sequence = 0;

  const tracked = new Map<string, Tracked>();

  // The VM that startCounting last named for each imp. A look that holds an earlier boot's handle
  // belongs to that boot, and its numbers must not replace the later boot's.
  const counting = new Map<string, string>();

  const readCounters = async (vm: SampledVm): Promise<Reading | null> => {
    const readNetwork = () => {
      const network = vm.tap === null ? null : readers.readNetBytes(vm.tap);

      return network === null ? null : { ...network };
    };

    if (readers.host.readUsage !== undefined) {
      const usage = await readers.host.readUsage(vm.handle.vmId, vm.impId, readNetwork);

      return usage === null
        ? null
        : {
            cpuUsec: Math.round(usage.cpuMs * 1000),
            throttledUsec: Math.round(usage.throttledMs * 1000),
            source: usage.source,
            network: usage.network,
          };
    }

    const stat = readers.host.cgroups?.readCpuStat(vm.impId) ?? null;
    const ticks = stat === null ? await readers.host.readCpuTicks(vm.handle) : null;
    const net = readNetwork();

    return {
      cpuUsec: stat?.usageUsec ?? (ticks ?? 0) * USEC_PER_TICK,
      throttledUsec: stat?.throttledUsec ?? 0,
      source: stat === null ? 'ticks' : 'cgroup',
      network: net,
    };
  };

  const readVmSample = async (
    vm: SampledVm,
  ): Promise<{ entry: Tracked; delta: ResourceDelta | null }> => {
    sequence += 1;

    const started = sequence;
    const now = readers.now();

    const counters = await readCounters(vm);
    const memory = await readers.host.readVmMemory(vm.handle);
    const readThreads = await readers.host.threads?.readThreadIds(vm.handle);

    const threads = readThreads ?? [];
    const previous = tracked.get(vm.impId);

    const observed =
      counters !== null || memory.ramMib !== null || memory.rssMib !== null || threads.length > 0;

    const countedVmId = counting.get(vm.impId);
    const isEarlierBoot = countedVmId !== undefined && countedVmId !== vm.handle.vmId;

    if (previous?.vmId === vm.handle.vmId && previous.sequence > started) {
      return { entry: previous, delta: null };
    }

    if (previous?.vmId !== vm.handle.vmId || isEarlierBoot) {
      const entry = {
        sequence: started,
        vmId: vm.handle.vmId,
        since: now,
        last: counters,
        seenAt: observed ? now : null,
        lastAt: now,
        totals: ZERO,
        sample: buildSample({ now, since: now, totals: ZERO, memory, cpuPercent: undefined }),
        threadIds: new Set(threads),
      };

      if (!isEarlierBoot) {
        tracked.set(vm.impId, entry);
      }

      return { entry, delta: null };
    }

    if (counters === null || previous.last === null) {
      const entry = {
        ...previous,
        sequence: started,
        last: counters ?? previous.last,
        seenAt: observed ? now : previous.seenAt,
        lastAt: counters === null ? previous.lastAt : now,
        sample: buildSample({
          now,
          since: previous.since,
          totals: previous.totals,
          memory,
          cpuPercent: undefined,
        }),
        threadIds: new Set([...previous.threadIds, ...threads]),
      };

      tracked.set(vm.impId, entry);

      return { entry, delta: null };
    }

    const sameSource = previous.last.source === counters.source;
    const before = previous.last.network;
    const after = counters.network;

    const step = {
      cpuUsec: sameSource ? readStep(previous.last.cpuUsec, counters.cpuUsec) : 0,
      throttledUsec: sameSource ? readStep(previous.last.throttledUsec, counters.throttledUsec) : 0,
      rx: before === null || after === null ? 0 : readStep(before.rxBytes, after.rxBytes),
      tx: before === null || after === null ? 0 : readStep(before.txBytes, after.txBytes),
    };

    const intervalMs = Math.max(1, now - previous.lastAt);
    const cpuPercent = (step.cpuUsec / 1000 / intervalMs) * 100;

    const totals = {
      cpuUsec: previous.totals.cpuUsec + step.cpuUsec,
      throttledUsec: previous.totals.throttledUsec + step.throttledUsec,
      rx: previous.totals.rx + step.rx,
      tx: previous.totals.tx + step.tx,
    };

    const entry = {
      sequence: started,
      vmId: vm.handle.vmId,
      since: previous.since,
      last: { ...counters, network: after ?? before },
      seenAt: now,
      lastAt: now,
      totals,
      sample: buildSample({ now, since: previous.since, totals, memory, cpuPercent }),
      threadIds: new Set([...previous.threadIds, ...threads]),
    };

    tracked.set(vm.impId, entry);

    return {
      entry,
      delta: {
        intervalMs,
        cpuPercent,
        cpuUsec: step.cpuUsec,
        throttledUsec: step.throttledUsec,
        netRxBytes: step.rx,
        netTxBytes: step.tx,
      },
    };
  };

  const readVmUsage = async (vm: SampledVm): Promise<ResourceDelta | null> => {
    const read = await readVmSample(vm);

    return read.delta;
  };

  return {
    readVmUsage,
    startCounting: async (vm) => {
      tracked.delete(vm.impId);
      counting.set(vm.impId, vm.handle.vmId);

      await readVmUsage(vm);
    },
    readSample: async (vm) => {
      const cached = tracked.get(vm.impId);

      if (cached?.vmId === vm.handle.vmId) {
        return cached.sample;
      }

      const read = await readVmSample(vm);

      return read.entry.sample;
    },
    readLastSeenAt: (impId) => {
      const seen = tracked.get(impId);

      return seen === undefined || seen.seenAt === null ? null : new Date(seen.seenAt);
    },
    listThreadOwners: (threadId) =>
      [...tracked.values()]
        .filter((entry) => entry.threadIds.has(threadId))
        .map((entry) => entry.vmId),
    keepOnly: (impIds) => {
      for (const impId of tracked.keys()) {
        if (!impIds.has(impId)) {
          tracked.delete(impId);
        }
      }

      for (const impId of counting.keys()) {
        if (!impIds.has(impId)) {
          counting.delete(impId);
        }
      }
    },
  };
}

interface BuildSampleOptions {
  readonly now: number;
  readonly since: number;
  readonly totals: Counters;
  readonly memory: VmMemory;
  readonly cpuPercent: number | undefined;
}

function buildSample(options: BuildSampleOptions): ResourceSample {
  const cpuPercent = options.cpuPercent;

  return {
    measuredAt: new Date(options.now),
    since: new Date(options.since),
    ...(cpuPercent !== undefined && { cpuPercent: Math.round(cpuPercent * 10) / 10 }),
    cpuThrottledMs: Math.round(options.totals.throttledUsec / 1000),
    netRxBytes: options.totals.rx,
    netTxBytes: options.totals.tx,
    ramMib: options.memory.ramMib,
    rssMib: options.memory.rssMib,
  };
}

function readStep(last: number, current: number): number {
  return current >= last ? current - last : current;
}
