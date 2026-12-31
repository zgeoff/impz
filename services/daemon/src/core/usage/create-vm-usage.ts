import { isDeepStrictEqual } from 'node:util';
import { getErrorMessage } from '@impz/shared';
import type { GuestNetBytes } from '../../host-net/net/read-guest-net-bytes';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { UsageStart, UsageStarts } from '../../vm/host/create-usage-starts';
import type { HostResources, VmMemory } from '../../vm/host/host-resources';
import { buildFirecrackerHandle } from '../../vm/imps-contract/vm-handle';

interface CountedImp {
  readonly id: string;
  readonly slot: number;
}

// The traffic and the throttled time count from when the guest answered after its start. The CPU
// time counts from this impd's first look.
export interface VMUsage {
  readonly cpuMs: number;
  readonly throttledMs: number;
  readonly receivedBytes: number;
  readonly sentBytes: number;

  // as of the look; null when the host can't say
  readonly ramMib: number | null;
  readonly residentMib: number | null;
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

interface CountedVM {
  readonly imp: CountedImp;
  readonly sequence: number;
  readonly start: UsageStart;

  // the start that is on the disk
  readonly stored: UsageStart | null;
  readonly last: Reading;
  readonly cpuUsec: number;
  readonly usage: VMUsage;
}

export interface VMUsageReader {
  // Sets where a VM's totals count from. An imp's cgroup and its network interface outlive a VM, so
  // their counts hold what earlier VMs of the imp used.
  readonly startCounting: (imp: CountedImp, vmID: string) => Promise<void>;

  // looks at the VM now; null when it is gone
  readonly readUsage: (vmID: string) => Promise<VMUsage | null>;

  // what the last look read, or a look when there was none
  readonly readLastUsage: (vmID: string) => Promise<VMUsage | null>;

  // Forgets every other VM. The next look at one of those goes on from its stored start.
  readonly keepOnly: (vmIDs: ReadonlySet<string>) => void;
}

export function createVMUsage(readers: UsageReaders): VMUsageReader {
  let sequence = 0;

  const counted = new Map<string, CountedVM>();

  const lookAt = async (imp: CountedImp, vmID: string): Promise<VMUsage | null> => {
    sequence += 1;

    const started = sequence;

    const counters = await readCounters(readers, imp, vmID);

    if (counters === null) {
      return null;
    }

    const memory = await readers.host.readVmMemory(buildFirecrackerHandle(vmID));

    const known = counted.get(vmID);

    // a later look ended first, and its counts are the newer ones
    if (known !== undefined && known.sequence > started) {
      return known.usage;
    }

    const stored = known === undefined ? readers.starts.read(vmID) : known.stored;
    const start = pickStart(known?.start ?? stored, known?.last ?? null, counters);
    const last = pickLast(known?.last ?? null, counters);
    const cpuUsec = (known?.cpuUsec ?? 0) + countCPU(known?.last ?? null, counters);
    const usage = buildUsage({ start, last, cpuUsec, memory });

    counted.set(vmID, {
      imp,
      sequence: started,
      start,
      stored: writeStart(readers.starts, { impID: imp.id, vmID }, start, stored),
      last,
      cpuUsec,
      usage,
    });

    return usage;
  };

  const readUsage = async (vmID: string): Promise<VMUsage | null> => {
    const known = counted.get(vmID);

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
    readUsage,
    readLastUsage: (vmID) => {
      const last = counted.get(vmID);

      return last === undefined ? readUsage(vmID) : Promise.resolve(last.usage);
    },
    keepOnly: (vmIDs) => {
      for (const vmID of counted.keys()) {
        if (!vmIDs.has(vmID)) {
          counted.delete(vmID);
        }
      }
    },
  };
}

// /proc/<pid>/stat counts CPU time in USER_HZ ticks, hundredths of a second.
const USEC_PER_TICK = 10_000;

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

interface BuildUsageOptions {
  readonly start: UsageStart;
  readonly last: Reading;
  readonly cpuUsec: number;
  readonly memory: VmMemory;
}

function buildUsage(options: BuildUsageOptions): VMUsage {
  const countTotal = (counter: keyof UsageStart): number => {
    const start = options.start[counter];
    const last = options.last[counter];

    return start === null || last === null ? 0 : last - start;
  };

  return {
    cpuMs: options.cpuUsec / 1000,
    throttledMs: countTotal('throttledUsec') / 1000,
    receivedBytes: countTotal('rxBytes'),
    sentBytes: countTotal('txBytes'),
    ramMib: options.memory.ramMib,
    residentMib: options.memory.rssMib,
  };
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
