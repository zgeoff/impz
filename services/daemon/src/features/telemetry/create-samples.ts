import type { PassListener, UsageReading, VMUse } from './types';

interface SampledImp {
  readonly id: string;
  readonly state: string;
  readonly vmID: string | null;
}

export interface SampleDeps {
  readonly imps: {
    readonly listImps: (which: 'all') => Promise<readonly SampledImp[]>;

    // null when the VM is gone
    readonly readUsage: (vmID: string) => Promise<UsageReading | null>;
  };
  readonly nowMs: () => number;
}

interface Look {
  readonly vmID: string;
  readonly atMs: number;
  readonly usage: UsageReading;

  // null after the first look at the VM
  readonly cpuPercent: number | null;
}

interface Sample {
  readonly measuredAt: Date;
  readonly cpuPercent?: number;
  readonly cpuThrottledMs: number;
  readonly netRxBytes: number;
  readonly netTxBytes: number;
}

export function createSamples(deps: SampleDeps) {
  const looks = new Map<string, Look>();
  const listeners = new Set<PassListener>();

  const lookAt = async (impID: string, vmID: string): Promise<VMUse | null> => {
    // the core reads the counters first, and what it reads after them can be slow
    const atMs = deps.nowMs();

    const usage = await deps.imps.readUsage(vmID);

    if (usage === null) {
      looks.delete(impID);

      return null;
    }

    const last = looks.get(impID);

    // the first look at a VM only sets where to count from
    const use = last?.vmID === vmID ? buildUse(last.usage, usage, atMs - last.atMs) : null;

    looks.set(impID, { vmID, atMs, usage, cpuPercent: use?.cpuPercent ?? null });

    return use;
  };

  return {
    // Looks at each running VM, the ones of hidden helpers too, since they use the host as well
    runPass: async (): Promise<void> => {
      const imps = await deps.imps.listImps('all');

      const running = new Map<string, string>();

      for (const imp of imps) {
        if (imp.state === 'running' && imp.vmID !== null) {
          running.set(imp.id, imp.vmID);
        }
      }

      const uses: VMUse[] = [];

      for (const [impID, vmID] of running) {
        const use = await lookAt(impID, vmID);

        if (use !== null) {
          uses.push(use);
        }
      }

      for (const impID of looks.keys()) {
        if (!running.has(impID)) {
          looks.delete(impID);
        }
      }

      for (const listener of listeners) {
        listener(uses);
      }
    },

    // undefined for an imp that doesn't run, and until a pass has seen the VM that it has now
    findSample: (imp: SampledImp): Sample | undefined => {
      const look = imp.state === 'running' ? looks.get(imp.id) : undefined;

      return look === undefined || look.vmID !== imp.vmID ? undefined : toSample(look);
    },
    followPasses: (listener: PassListener): (() => void) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function buildUse(last: UsageReading, now: UsageReading, sinceMs: number): VMUse {
  const intervalMs = Math.max(1, sinceMs);

  return {
    intervalMs,
    cpuPercent: (countStep(last.cpuMs, now.cpuMs) / intervalMs) * 100,
    throttledMs: countStep(last.throttledMs, now.throttledMs),
    receivedBytes: countStep(last.receivedBytes, now.receivedBytes),
    sentBytes: countStep(last.sentBytes, now.sentBytes),
  };
}

// A count below the last one is a new count, and its whole value is new. The first count of a total
// adds nothing, since what an earlier impd exported may be in it.
function countStep(last: number | null, now: number | null): number {
  if (last === null || now === null) {
    return 0;
  }

  return now >= last ? now - last : now;
}

function toSample(look: Look): Sample {
  return {
    measuredAt: new Date(look.atMs),
    ...(look.cpuPercent !== null && { cpuPercent: Math.round(look.cpuPercent * 10) / 10 }),
    cpuThrottledMs: Math.round(look.usage.throttledMs ?? 0),
    netRxBytes: look.usage.receivedBytes ?? 0,
    netTxBytes: look.usage.sentBytes ?? 0,
  };
}
