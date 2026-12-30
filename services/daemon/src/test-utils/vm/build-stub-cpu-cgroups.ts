import type { CpuSettings } from '../../platform/db/list-imps';
import type { CpuCgroups, CpuStat, ImpCgroup } from '../../vm/backends/firecracker/cpu-cgroups';

interface StubCgroup {
  cpu: CpuSettings;
  memoryMib: number;
  guestMib: number | null;
  readonly pids: number[];
}

interface StubCpuCgroupsOptions {
  readonly isEnforced?: boolean;
  readonly isMemoryEnforced?: boolean;
  readonly isPoolCapEnforced?: boolean;
}

export function buildStubCpuCgroups(options: StubCpuCgroupsOptions = {}) {
  const isEnforced = options.isEnforced ?? true;

  const groups = new Map<string, StubCgroup>();

  const calls: string[] = [];

  // the guest sizes that a real cgroup keeps in memory, which a new process lacks, and every
  // memory.max that the limit wrote, in MiB
  const guestMibs = new Map<string, number>();
  const oomBaselines = new Map<string, number>();

  const memoryMaxWrites: { readonly impId: string; readonly guestMib: number }[] = [];

  const oomKills = new Map<string, number>();
  const cpuStats = new Map<string, CpuStat>();

  const startGroup = (impId: string, cpu: CpuSettings, memoryMib: number): StubCgroup => {
    const known = groups.get(impId);
    const group = known ?? { cpu, memoryMib, guestMib: null, pids: [] };

    group.cpu = cpu;
    group.memoryMib = memoryMib;

    oomBaselines.set(impId, oomKills.get(impId) ?? 0);
    groups.set(impId, group);

    return group;
  };

  const cgroups: CpuCgroups = {
    isEnforced,
    isMemoryEnforced: isEnforced && options.isMemoryEnforced === true,
    isPoolCapEnforced: isEnforced && options.isPoolCapEnforced === true,
    probeExclusive: () => true,
    setPoolMib: (impId, mib) => {
      calls.push(`pool ${impId} ${mib === null ? 'max' : String(mib)}`);

      return isEnforced && options.isPoolCapEnforced === true;
    },
    readPoolMib: (impId, pid) => (groups.get(impId)?.pids.includes(pid) === true ? 0 : null),
    setup: (impId, cpu, memoryMib): ImpCgroup | null => {
      calls.push(`setup ${impId} ${formatCpu(cpu)}`);

      if (!isEnforced) {
        return null;
      }

      startGroup(impId, cpu, memoryMib);

      if (!guestMibs.has(impId)) {
        guestMibs.set(impId, memoryMib);
      }

      memoryMaxWrites.push({ impId, guestMib: guestMibs.get(impId) ?? memoryMib });

      return {
        procsPath: `/sys/fs/cgroup/imps/${impId}/cgroup.procs`,
        liftLimit: () => {
          calls.push(`lift ${impId}`);
        },
        applyLimit: () => {
          calls.push(`limit ${impId}`);
        },
        liftMemoryLimit: () => {
          calls.push(`lift memory ${impId}`);
        },
      };
    },
    writeLimits: (impId, _pid, settings) => {
      if (!isEnforced || !groups.has(impId)) {
        throw new Error(`No CPU cgroup for ${impId}`);
      }

      if (settings.memoryMib !== undefined && !cgroups.isMemoryEnforced) {
        throw new Error(`No memory controller for ${impId}`);
      }

      cgroups.apply(impId, settings);

      if (settings.memoryMib !== undefined) {
        cgroups.setGuestMib(impId, settings.memoryMib);
      }
    },
    apply: (impId, cpu) => {
      calls.push(`apply ${impId} ${formatCpu(cpu)}`);

      const group = groups.get(impId);

      if (group !== undefined) {
        group.cpu = cpu;
      }
    },
    adopt: (impId, pid, cpu, memoryMib) => {
      calls.push(`adopt ${impId} ${String(pid)}`);

      if (isEnforced) {
        startGroup(impId, cpu, memoryMib).pids.push(pid);
      }
    },
    remove: (impId) => {
      calls.push(`remove ${impId}`);
      groups.delete(impId);
      guestMibs.delete(impId);

      return Promise.resolve();
    },
    setGuestMib: (impId, guestMib) => {
      calls.push(`memory ${impId} ${String(guestMib)}`);
      guestMibs.set(impId, guestMib);
      memoryMaxWrites.push({ impId, guestMib });

      const group = groups.get(impId);

      if (group !== undefined) {
        group.guestMib = guestMib;
      }
    },
    removeOrphans: (impIds) => {
      const orphans = [...groups.keys()].filter((impId) => !impIds.has(impId));

      for (const impId of orphans) {
        calls.push(`remove ${impId}`);
        groups.delete(impId);
      }

      return orphans;
    },

    readCpuStat: (impId) =>
      groups.has(impId) ? (cpuStats.get(impId) ?? { usageUsec: 0, throttledUsec: 0 }) : null,
    readOomKills: (impId) => (groups.has(impId) ? (oomKills.get(impId) ?? 0) : null),
    probeOomKillSinceStart: (impId) => {
      const baseline = oomBaselines.get(impId);

      return baseline !== undefined && (oomKills.get(impId) ?? 0) > baseline;
    },
    kill: (impId) => {
      calls.push(`kill ${impId}`);
    },
  };

  return {
    cgroups,
    calls,
    oomKills,
    cpuStats,
    memoryMaxWrites,

    // what a restart does to a real cgroup object: the sizes and the kill counts that it kept in
    // memory are gone
    forgetProcessState: () => {
      guestMibs.clear();
      oomBaselines.clear();
    },

    listGroups: (): string[] => [...groups.keys()].toSorted(),

    readGroup: (impId: string) => {
      const group = groups.get(impId);

      return group === undefined
        ? null
        : {
            cpu: group.cpu,
            memoryMib: group.memoryMib,
            guestMib: group.guestMib,
            pids: [...group.pids],
          };
    },
  };
}

function formatCpu(cpu: Readonly<CpuSettings>): string {
  return `${String(cpu.limit)}/${String(cpu.weight)}`;
}
