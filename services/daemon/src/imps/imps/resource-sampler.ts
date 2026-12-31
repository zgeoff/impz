import { isDeepStrictEqual } from 'node:util';
import type { GuestNetBytes } from '../../host-net/net/read-guest-net-bytes';
import type { UsageStart, UsageStarts } from '../../vm/host/create-usage-starts';
import type { HostResources, VmMemory } from '../../vm/host/host-resources';
import type { ResourceDelta } from '../../vm/host/resource-delta';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';

// /proc/<pid>/stat counts CPU time in USER_HZ ticks, hundredths of a second.
const USEC_PER_TICK = 10_000;

interface ResourceSample {
  readonly measuredAt: Date;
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
  readonly starts: UsageStarts;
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
  readonly start: UsageStart | null;
  readonly last: Reading | null;
  readonly seenAt: number | null;
  readonly lastAt: number;
  readonly sample: ResourceSample;

  // A thread that an oops killed leaves the task list before the process dies,
  // so the set keeps every thread seen at any look.
  readonly threadIds: ReadonlySet<number>;
}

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

    const known = previous?.vmId === vm.handle.vmId && !isEarlierBoot ? previous : null;
    const before = known?.last ?? null;
    const savedStart = known?.start ?? readers.starts.read(vm.handle.vmId);
    const start = counters === null ? savedStart : pickStart(savedStart, before, counters);

    const last =
      counters === null
        ? before
        : { ...counters, network: counters.network ?? before?.network ?? null };

    const delta =
      counters === null || before === null || known === null
        ? null
        : buildDelta(before, counters, Math.max(1, now - known.lastAt));

    const entry = {
      sequence: started,
      vmId: vm.handle.vmId,
      start,
      last,
      seenAt: observed ? now : (known?.seenAt ?? null),
      lastAt: counters === null ? (known?.lastAt ?? now) : now,
      sample: buildSample({ now, start, last, memory, cpuPercent: delta?.cpuPercent }),
      threadIds: new Set([...(known?.threadIds ?? []), ...threads]),
    };

    if (!isEarlierBoot) {
      tracked.set(vm.impId, entry);

      if (start !== null && !isDeepStrictEqual(start, savedStart)) {
        readers.starts.write(vm.impId, vm.handle.vmId, start);
      }
    }

    return { entry, delta };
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

// Where to count a VM's totals from. It stays as it is until a counter starts again.
function pickStart(
  start: UsageStart | null,
  before: Reading | null,
  counters: Reading,
): UsageStart {
  if (start === null) {
    return { throttledUsec: counters.throttledUsec, network: counters.network };
  }

  const isSwitched = before !== null && before.source !== counters.source;

  return {
    throttledUsec: isSwitched
      ? start.throttledUsec + counters.throttledUsec - before.throttledUsec
      : moveStart(start.throttledUsec, before?.throttledUsec, counters.throttledUsec),
    network:
      start.network === null || counters.network === null
        ? (start.network ?? counters.network)
        : {
            rxBytes: moveStart(
              start.network.rxBytes,
              before?.network?.rxBytes,
              counters.network.rxBytes,
            ),
            txBytes: moveStart(
              start.network.txBytes,
              before?.network?.txBytes,
              counters.network.txBytes,
            ),
          },
  };
}

// A count below the last one is a new count, and its whole value is new. The first look after a
// start of impd has only the stored start to compare with.
function moveStart(start: number, last: number | undefined, current: number): number {
  return current < (last ?? start) ? start - (last ?? start) : start;
}

function buildDelta(before: Reading, counters: Reading, intervalMs: number): ResourceDelta {
  const sameSource = before.source === counters.source;
  const cpuUsec = sameSource ? countStep(before.cpuUsec, counters.cpuUsec) : 0;

  const countNetworkStep = (direction: 'rxBytes' | 'txBytes'): number =>
    before.network === null || counters.network === null
      ? 0
      : countStep(before.network[direction], counters.network[direction]);

  return {
    intervalMs,
    cpuPercent: (cpuUsec / 1000 / intervalMs) * 100,
    cpuUsec,
    throttledUsec: sameSource ? countStep(before.throttledUsec, counters.throttledUsec) : 0,
    netRxBytes: countNetworkStep('rxBytes'),
    netTxBytes: countNetworkStep('txBytes'),
  };
}

function countStep(last: number, current: number): number {
  return current >= last ? current - last : current;
}

interface BuildSampleOptions {
  readonly now: number;
  readonly start: UsageStart | null;
  readonly last: Reading | null;
  readonly memory: VmMemory;
  readonly cpuPercent: number | undefined;
}

function buildSample(options: BuildSampleOptions): ResourceSample {
  const throttledUsec = countSince(options.start?.throttledUsec, options.last?.throttledUsec);
  const from = options.start?.network;
  const to = options.last?.network;

  return {
    measuredAt: new Date(options.now),
    ...(options.cpuPercent !== undefined && {
      cpuPercent: Math.round(options.cpuPercent * 10) / 10,
    }),
    cpuThrottledMs: Math.round(throttledUsec / 1000),
    netRxBytes: countSince(from?.rxBytes, to?.rxBytes),
    netTxBytes: countSince(from?.txBytes, to?.txBytes),
    ramMib: options.memory.ramMib,
    rssMib: options.memory.rssMib,
  };
}

function countSince(start: number | undefined, last: number | undefined): number {
  return start === undefined || last === undefined ? 0 : last - start;
}
