import { match } from 'ts-pattern';
import type { MemoryDeps, RamGovernor } from '../../core/host-memory/ram-governor';
import { buildRefused } from '../../core/tables/refused';
import { buildKeyedMutex } from '../../platform/process/keyed-mutex';
import type { HugePagePool } from '../../vm/backends/firecracker/read-huge-page-pool';
import type { VmRam } from '../../vm/backends/firecracker/read-vm-memory';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';
import { createTestBackground } from '../platform/create-test-background';
import { buildStubHostResources } from '../vm/build-stub-host-resources';

interface HostImp {
  awake: boolean;
  rssMib: number;
  lastActiveAt: number;
  held: boolean;
  busy: boolean;

  failsSleep: boolean;

  spareMib: number;

  // A guest whose pages drop and fault back in during a page walk: the next walk sees this many
  // MiB while the resident count before and after it stays the same.
  dipMib: number | null;

  // a guest on 2 MiB pages: its memory, and the pool pages it holds
  hugePagesMib: number;
  hugetlbMib: number;

  // pool pages the guest faults in while a read of its count runs, taken once
  faultMibOnRead: number;

  // pool pages the guest faults in while each read of its count runs, so its count never settles
  faultMibOnEveryRead: number;
}

export type HostChange =
  | { readonly kind: 'rss'; readonly id: string; readonly mib: number }
  | { readonly kind: 'dip'; readonly id: string; readonly mib: number }
  | { readonly kind: 'hold'; readonly id: string; readonly on: boolean }
  | { readonly kind: 'busy'; readonly id: string; readonly on: boolean }
  | { readonly kind: 'failSleep'; readonly id: string; readonly on: boolean }
  | { readonly kind: 'spare'; readonly id: string; readonly mib: number }
  | { readonly kind: 'touch'; readonly id: string }
  | { readonly kind: 'stop'; readonly id: string }
  | { readonly kind: 'tick'; readonly durationMs: number };

interface StubGovernedHostOptions {
  readonly budgetMib: number;
  readonly ids: readonly string[];

  readonly awake: readonly {
    readonly id: string;
    readonly rssMib: number;
    readonly failsSleep?: boolean;
    readonly hugePagesMib?: number;
    readonly hugetlbMib?: number;
    readonly faultMibOnRead?: number;
    readonly faultMibOnEveryRead?: number;
  }[];

  readonly hugePool?: HugePagePool;

  // whether the host caps each VM's pool pages, as the kernel does: no cap under what a guest holds
  readonly isPoolCapped?: boolean;

  // the guests whose VM runs outside its cgroup, where its cap reaches none of its pages
  readonly outsideCap?: readonly string[];
}

type SleepOutcome = 'slept' | 'skipped' | 'failed' | 'diskFull';

const HELD_FOREVER = Number.MAX_SAFE_INTEGER;

export interface RoomLeft {
  readonly overMib: number;
  readonly eligibleAwake: number;
}

export function createStubGovernedHost(options: Readonly<StubGovernedHostOptions>) {
  const imps = new Map<string, HostImp>(
    options.ids.map((id) => [
      id,
      {
        awake: false,
        rssMib: 0,
        lastActiveAt: 0,
        held: false,
        busy: false,
        failsSleep: false,
        spareMib: 0,
        dipMib: null,
        hugePagesMib: 0,
        hugetlbMib: 0,
        faultMibOnRead: 0,
        faultMibOnEveryRead: 0,
      },
    ]),
  );

  for (const [index, imp] of options.awake.entries()) {
    imps.set(imp.id, {
      awake: true,
      rssMib: imp.rssMib,
      lastActiveAt: index,
      held: false,
      busy: false,
      failsSleep: imp.failsSleep ?? false,
      spareMib: 0,
      dipMib: null,
      hugePagesMib: imp.hugePagesMib ?? 0,
      hugetlbMib: imp.hugetlbMib ?? 0,
      faultMibOnRead: imp.faultMibOnRead ?? 0,
      faultMibOnEveryRead: imp.faultMibOnEveryRead ?? 0,
    });
  }

  const pool = options.hugePool === undefined ? null : { ...options.hugePool };
  const clock = { now: 1_000_000 };
  const pacer: { pace: () => Promise<void> } = { pace: () => Promise.resolve() };

  const sleepCalls: {
    readonly id: string;
    readonly eligible: boolean;
    readonly outcome: SleepOutcome;
  }[] = [];

  const refusals = new Map<string, Exclude<SleepOutcome, 'slept'>>();

  const mutex = buildKeyedMutex();

  const getImp = (id: string): HostImp => {
    const imp = imps.get(id);

    if (imp === undefined) {
      throw new Error(`no imp ${id}`);
    }

    return imp;
  };

  const trySleep = async (id: string): Promise<SleepOutcome> => {
    const tried = await mutex.tryRunExclusive(id, async (): Promise<SleepOutcome> => {
      await pacer.pace();

      const imp = getImp(id);
      const eligible = imp.awake && !imp.held && !imp.busy;
      const failedOutcome = imp.failsSleep ? 'failed' : 'slept';
      const outcome: SleepOutcome = eligible ? (refusals.get(id) ?? failedOutcome) : 'skipped';

      sleepCalls.push({ id, eligible, outcome });

      if (outcome === 'slept') {
        imp.awake = false;
      }

      return outcome;
    });

    return tried.ran ? tried.value : 'skipped';
  };

  const trySleepVictim: MemoryDeps['trySleep'] = async (id) => {
    const outcome = await trySleep(id);

    return match(outcome)
      .with('slept', () => null)
      .with('skipped', () => buildRefused('BUSY', 'It is in use.'))
      .with('failed', () => buildRefused('SLEEP_FAILED', 'Its snapshot failed.'))
      .with('diskFull', () => buildRefused('DISK_FULL', 'The disk has no room.'))
      .exhaustive();
  };

  // The stub has no KSM, so a VM owns every page it holds resident, its pool pages among them.
  const readRss = (handle: VmHandle): Promise<VmRam | null> => {
    const imp = imps.get(handle.vmId);
    const reading = imp?.awake === true ? { ramMib: imp.rssMib, hugetlbMib: imp.hugetlbMib } : null;

    return Promise.resolve(reading);
  };

  // each VM's cap in MiB, null where it was lifted
  const poolCaps = new Map<string, number | null>();

  const poolCap = {
    setMib: (id: string, mib: number | null): boolean => {
      if (mib !== null && mib < (imps.get(id)?.hugetlbMib ?? 0)) {
        return false;
      }

      poolCaps.set(id, mib);

      return true;
    },
    probeCapped: (id: string): Promise<boolean> =>
      Promise.resolve(options.outsideCap?.includes(id) !== true),
  };

  const deps = {
    budgetMib: options.budgetMib,
    listAwake: async (): ReturnType<MemoryDeps['listAwake']> => {
      await pacer.pace();

      return [...imps]
        .filter(([, imp]) => imp.awake)
        .map(([id, imp]) => ({
          id,
          name: id,
          attributes: { id, name: id, project: null, owner: null, labels: {} },
          handle: { vmm: 'firecracker' as const, vmId: id },
          lastActiveAt: imp.lastActiveAt,
          holdUntil: imp.held ? HELD_FOREVER : null,
          hugePagesMib: imp.hugePagesMib,
        }));
    },
    host: buildStubHostResources({
      ...(options.isPoolCapped === true && { poolCap }),
      hugePages: {
        readMappedMib: () => Promise.resolve(null),
        readPool: (): HugePagePool | null => (pool === null ? null : { ...pool }),
        readHugetlbMib: (handle: VmHandle): Promise<number> => {
          const imp = imps.get(handle.vmId);

          if (imp?.awake !== true) {
            return Promise.resolve(0);
          }

          const hugetlbMib = imp.hugetlbMib;
          const faultedMib = imp.faultMibOnRead + imp.faultMibOnEveryRead;

          if (pool !== null) {
            pool.freeMib -= faultedMib;
          }

          imp.hugetlbMib += faultedMib;
          imp.faultMibOnRead = 0;

          return Promise.resolve(hugetlbMib);
        },
      },
      readVmRam: (handle: VmHandle): Promise<VmRam | null> => {
        const imp = imps.get(handle.vmId);
        const dipMib = imp?.awake === true ? imp.dipMib : null;

        if (imp === undefined || dipMib === null) {
          return readRss(handle);
        }

        imp.dipMib = null;

        return Promise.resolve({ ramMib: dipMib, hugetlbMib: imp.hugetlbMib });
      },
      readResidentRam: readRss,
    }),
    isBusy: (id: string): boolean => getImp(id).busy,
    trySleep: trySleepVictim,

    tryUnplug: async (ids: readonly string[]): Promise<number> => {
      await pacer.pace();

      const givers = [...imps].filter(([id, imp]) => imp.awake && !imp.busy && ids.includes(id));

      return givers.reduce((freedMib, [, imp]) => {
        const mib = Math.min(imp.spareMib, imp.rssMib);

        imp.rssMib -= mib;
        imp.spareMib = 0;

        return freedMib + mib;
      }, 0);
    },
    now: (): number => clock.now,
    monotonicNow: (): number => clock.now,
    wait: (delayMs: number) => {
      clock.now += delayMs;

      return Promise.resolve();
    },
    background: createTestBackground(),
  } satisfies MemoryDeps;

  return {
    imps,
    pacer,
    poolCaps,
    sleepCalls,
    trySleep,
    deps,
    findImp: getImp,

    markAdmitted: (id: string): void => {
      Object.assign(getImp(id), { awake: true, rssMib: 0, lastActiveAt: clock.now });
    },

    readReservation: async (
      id: string,
      governor: Pick<RamGovernor, 'readUsage'>,
    ): Promise<number> => {
      const imp = getImp(id);

      if (imp.awake) {
        return 0;
      }

      const asleep = await governor.readUsage();

      Object.assign(imp, { awake: true, rssMib: 1_000_000 });

      const measured = await governor.readUsage();

      Object.assign(imp, { awake: false, rssMib: 0 });

      return asleep.reservedMib - measured.reservedMib;
    },

    getRoomLeft: (): RoomLeft => {
      const awake = [...imps].filter(([, imp]) => imp.awake);
      const usedMib = awake.reduce((sum, [, imp]) => sum + imp.rssMib, 0);

      const eligible = awake.filter(
        ([id, imp]) => !imp.held && !imp.busy && !imp.failsSleep && !refusals.has(id),
      );

      return { overMib: usedMib - options.budgetMib, eligibleAwake: eligible.length };
    },

    refuseSleep: (id: string, outcome: Exclude<SleepOutcome, 'slept'>): void => {
      refusals.set(id, outcome);
    },

    applyChange: (change: HostChange, governor: Pick<RamGovernor, 'release'>): void => {
      if (change.kind === 'tick') {
        clock.now += change.durationMs;

        return;
      }

      const imp = getImp(change.id);

      match(change)
        .with({ kind: 'rss' }, (rss) => {
          imp.rssMib = rss.mib;
        })
        .with({ kind: 'dip' }, (dip) => {
          imp.dipMib = dip.mib;
        })
        .with({ kind: 'hold' }, (hold) => {
          imp.held = hold.on;
        })
        .with({ kind: 'busy' }, (busy) => {
          imp.busy = busy.on;
        })
        .with({ kind: 'failSleep' }, (failSleep) => {
          imp.failsSleep = failSleep.on;
        })
        .with({ kind: 'spare' }, (spare) => {
          imp.spareMib = spare.mib;
        })
        .with({ kind: 'touch' }, () => {
          imp.lastActiveAt = clock.now;
        })
        .with({ kind: 'stop' }, (stop) => {
          imp.awake = false;

          governor.release(stop.id);
        })
        .exhaustive();
    },
  };
}
