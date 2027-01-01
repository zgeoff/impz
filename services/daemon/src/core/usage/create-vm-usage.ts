import { isDeepStrictEqual } from 'node:util';
import { getErrorMessage } from '@impz/shared';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { UsageStart, UsageStarts } from '../../vm/host/create-usage-starts';
import type { HostResources, VmMemory } from '../../vm/host/host-resources';
import type { GuestNetBytes } from '../drivers/network/types';
import { buildFirecrackerHandle } from '../drivers/vm/vm-handle';

interface CountedImp {
  readonly id: string;
  readonly slot: number;
}

// The traffic and the throttled time count from when the guest answered after its start, and are null
// until a look has read their counter. The CPU time counts from this impd's first look.
interface VMUsage {
  readonly cpuMs: number;
  readonly throttledMs: number | null;
  readonly receivedBytes: number | null;
  readonly sentBytes: number | null;
}

interface UsageReaders {
  readonly host: Pick<HostResources, 'cgroups' | 'readCpuTicks' | 'readVmMemory' | 'readUsage'>;
  readonly readNetBytes: (networkInterface: string) => GuestNetBytes | null;
  readonly findInterface: (imp: CountedImp) => string | null;

  // the imp whose VM it is now
  readonly readImp: (vmID: string) => Promise<CountedImp | null>;
  readonly starts: UsageStarts;
}

interface Reading {
  readonly source: 'cgroup' | 'ticks';
  readonly cpuUsec: number;

  // null for a counter that the look couldn't read
  readonly throttledUsec: number | null;
  readonly rxBytes: number | null;
  readonly txBytes: number | null;
}

interface Count {
  readonly start: UsageStart;

  // the start that is on the disk
  readonly stored: UsageStart | null;
  readonly last: Reading;
  readonly cpuUsec: number;
}

interface SeenVM {
  readonly imp: CountedImp;
  readonly sequence: number;
  readonly memory: VmMemory;

  // null until a look has read the VM's counters
  readonly count: Count | null;

  // what the last look read; null when it couldn't
  readonly usage: VMUsage | null;
}

export interface VMUsageReader {
  // Sets where a VM's totals count from. An imp's cgroup and its network interface outlive a VM, so
  // their counts hold what earlier VMs of the imp used.
  readonly startCounting: (imp: CountedImp, vmID: string) => Promise<void>;

  // looks at the VM now; null when it is gone
  readonly readUsage: (vmID: string) => Promise<VMUsage | null>;

  // The CPU time of the VM's own process since it started, and null when that can't be read. It is no
  // look: `readUsage` counts from its own last look, and counts the imp's whole cgroup where it can,
  // which holds the page handler of a restored VM as well.
  readonly readCPUMs: (vmID: string) => Promise<number | null>;

  // the VM's memory as of the last look, or of a look now when there was none
  readonly readMemory: (vmID: string) => Promise<VmMemory>;

  // Forgets every other VM. The next look at one of those goes on from its stored start.
  readonly keepOnly: (isKept: (vmID: string) => boolean) => void;
}

// /proc/<pid>/stat counts CPU time in USER_HZ ticks, hundredths of a second.
const USEC_PER_TICK = 10_000;

export function createVMUsage(readers: UsageReaders): VMUsageReader {
  let sequence = 0;

  const seen = new Map<string, SeenVM>();

  const lookAt = async (imp: CountedImp, vmID: string): Promise<SeenVM> => {
    sequence += 1;

    const started = sequence;

    const counters = await readCounters(readers, imp, vmID);
    const memory = await readers.host.readVmMemory(buildFirecrackerHandle(vmID));

    const known = seen.get(vmID);

    // A later look ended first, and its numbers are the newer ones. When it could count nothing, this
    // look's counters still say where to count from.
    if (known !== undefined && known.sequence > started && known.count !== null) {
      return known;
    }

    const before = known?.count ?? null;

    const count =
      counters === null
        ? before
        : countUp(readers.starts, { impID: imp.id, vmID }, before, counters);

    const look = {
      imp,
      sequence: started,
      memory,
      count,
      usage: counters === null || count === null ? null : toUsage(count),
    };

    seen.set(vmID, look);

    return look;
  };

  const lookNow = async (vmID: string): Promise<SeenVM | null> => {
    const known = seen.get(vmID);

    if (known !== undefined) {
      return lookAt(known.imp, vmID);
    }

    const imp = await readers.readImp(vmID);

    return imp === null ? null : lookAt(imp, vmID);
  };

  return {
    startCounting: async (imp, vmID) => {
      await lookAt({ id: imp.id, slot: imp.slot }, vmID);
    },
    readUsage: async (vmID) => {
      const look = await lookNow(vmID);

      return look?.usage ?? null;
    },
    readCPUMs: async (vmID) => {
      const ticks = await readers.host.readCpuTicks(buildFirecrackerHandle(vmID));

      return ticks === null ? null : (ticks * USEC_PER_TICK) / 1000;
    },
    readMemory: async (vmID) => {
      const look = seen.get(vmID);

      if (look !== undefined) {
        return look.memory;
      }

      const first = await lookNow(vmID);

      return first?.memory ?? { ramMib: null, rssMib: null };
    },
    keepOnly: (isKept) => {
      for (const vmID of seen.keys()) {
        if (!isKept(vmID)) {
          seen.delete(vmID);
        }
      }
    },
  };
}

async function readCounters(
  readers: UsageReaders,
  imp: CountedImp,
  vmID: string,
): Promise<Reading | null> {
  const readNetwork = () => {
    const networkInterface = readers.findInterface(imp);

    return networkInterface === null ? null : readers.readNetBytes(networkInterface);
  };

  if (readers.host.readUsage !== undefined) {
    const usage = await readers.host.readUsage(vmID, imp.id, readNetwork);

    return usage === null
      ? null
      : {
          source: usage.source,
          cpuUsec: Math.round(usage.cpuMs * 1000),
          throttledUsec: usage.source === 'ticks' ? null : Math.round(usage.throttledMs * 1000),
          rxBytes: usage.network?.rxBytes ?? null,
          txBytes: usage.network?.txBytes ?? null,
        };
  }

  const stat = readers.host.cgroups?.readCpuStat(imp.id) ?? null;

  const ticks =
    stat === null ? await readers.host.readCpuTicks(buildFirecrackerHandle(vmID)) : null;

  const network = readNetwork();

  return {
    source: stat === null ? 'ticks' : 'cgroup',
    cpuUsec: stat?.usageUsec ?? (ticks ?? 0) * USEC_PER_TICK,
    throttledUsec: stat?.throttledUsec ?? null,
    rxBytes: network?.rxBytes ?? null,
    txBytes: network?.txBytes ?? null,
  };
}

function countUp(
  starts: UsageStarts,
  vm: Readonly<{ impID: string; vmID: string }>,
  before: Count | null,
  counters: Reading,
): Count {
  const stored = before === null ? starts.read(vm.vmID) : before.stored;
  const last = before?.last ?? null;
  const start = pickStart(before?.start ?? stored, last, counters);

  return {
    start,
    last: pickLast(last, counters),
    cpuUsec: (before?.cpuUsec ?? 0) + countCPU(last, counters),
    stored: writeStart(starts, vm, start, stored),
  };
}

// Where to count a VM's totals from. It stays as it is until a counter starts again.
function pickStart(
  start: UsageStart | null,
  before: Reading | null,
  counters: Reading,
): UsageStart {
  return {
    throttledUsec: moveStart(
      start?.throttledUsec ?? null,
      before?.throttledUsec ?? null,
      counters.throttledUsec,
    ),
    rxBytes: moveStart(start?.rxBytes ?? null, before?.rxBytes ?? null, counters.rxBytes),
    txBytes: moveStart(start?.txBytes ?? null, before?.txBytes ?? null, counters.txBytes),
  };
}

// A count below the last one is a new count, and its whole value is new. The first look after a
// start of impd has only the stored start to compare with.
function moveStart(
  start: number | null,
  last: number | null,
  current: number | null,
): number | null {
  if (start === null || current === null) {
    return start ?? current;
  }

  const from = last ?? start;

  return current < from ? start - from : start;
}

// A counter that this look couldn't read keeps the count of the look before.
function pickLast(before: Reading | null, counters: Reading): Reading {
  return {
    ...counters,
    throttledUsec: counters.throttledUsec ?? before?.throttledUsec ?? null,
    rxBytes: counters.rxBytes ?? before?.rxBytes ?? null,
    txBytes: counters.txBytes ?? before?.txBytes ?? null,
  };
}

// The two sources count apart, so a change of source adds nothing.
function countCPU(before: Reading | null, counters: Reading): number {
  if (before?.source !== counters.source) {
    return 0;
  }

  return counters.cpuUsec >= before.cpuUsec ? counters.cpuUsec - before.cpuUsec : counters.cpuUsec;
}

// Answers what is on the disk now. A start that failed to store goes again at the next look, and
// fails no boot.
function writeStart(
  starts: UsageStarts,
  vm: Readonly<{ impID: string; vmID: string }>,
  start: UsageStart,
  stored: UsageStart | null,
): UsageStart | null {
  if (isDeepStrictEqual(start, stored)) {
    return stored;
  }

  try {
    return starts.write(vm.impID, vm.vmID, start) ? start : stored;
  } catch (error) {
    getImpdLogger('imps')
      .with({ imp: vm.impID })
      .warning('could not store where its totals start: {error}', {
        error: getErrorMessage(error),
      });

    return stored;
  }
}

function toUsage(count: Count): VMUsage {
  const countTotal = (counter: keyof UsageStart): number | null => {
    const start = count.start[counter];
    const last = count.last[counter];

    return start === null || last === null ? null : last - start;
  };

  const throttledUsec = countTotal('throttledUsec');

  return {
    cpuMs: count.cpuUsec / 1000,
    throttledMs: throttledUsec === null ? null : throttledUsec / 1000,
    receivedBytes: countTotal('rxBytes'),
    sentBytes: countTotal('txBytes'),
  };
}
