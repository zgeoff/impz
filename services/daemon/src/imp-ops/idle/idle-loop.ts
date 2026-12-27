import { findImpHandle } from '../../imps/imps/find-imp-handle';
import type { Imps } from '../../imps/imps/imp-service';
import { listImps, updateImpActivity, updateImpRequest } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { HostResources } from '../../vm/host/host-resources';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';
import type { ImpOpsConfig } from '../imp-ops-config';
import { checkIdle } from './check-idle';

// USER_HZ: /proc/<pid>/stat counts CPU time in 1/100 s on Linux
const TICKS_PER_SECOND = 100;

interface IdleLoopDeps {
  readonly config: Pick<ImpOpsConfig, 'idleTimeoutS' | 'idleCpuPercent'>;
  readonly db: ImpDatabase;
  readonly imps: Pick<
    Imps,
    'isImpBusy' | 'repairImp' | 'readActivity' | 'tracker' | 'trySleepImp' | 'watchdog'
  >;
  readonly now: () => number;
  readonly host: Pick<HostResources, 'readCpuTicks'>;
}

export interface IdleLoop {
  readonly runCheck: () => Promise<void>;
}

export function createIdleLoop(deps: IdleLoopDeps): IdleLoop {
  const samples = new Map<string, { vmId: string; ticks: number; at: number }>();

  const readNow = deps.now;

  const readCpuPercent = async (
    imp: ImpRecord,
    handle: VmHandle,
    now: number,
  ): Promise<number | null> => {
    const ticks = await deps.host.readCpuTicks(handle);

    const previous = samples.get(imp.id);

    if (ticks === null) {
      samples.delete(imp.id);

      return null;
    }

    samples.set(imp.id, { vmId: handle.vmId, ticks, at: now });

    if (previous?.vmId !== handle.vmId || now <= previous.at) {
      return null;
    }

    const cpuSeconds = (ticks - previous.ticks) / TICKS_PER_SECOND;

    return (cpuSeconds / ((now - previous.at) / 1000)) * 100;
  };

  const checkImp = async (imp: ImpRecord): Promise<void> => {
    const handle = findImpHandle(imp);

    if (imp.state !== 'running' || deps.imps.isImpBusy(imp.id)) {
      deps.imps.watchdog.forget(imp.id);

      return;
    }

    if (handle === null) {
      await deps.imps.repairImp(imp.id);

      deps.imps.watchdog.forget(imp.id);

      return;
    }

    const now = readNow();

    const cpuPercent = await readCpuPercent(imp, handle, now);
    const activity = await deps.imps.readActivity(imp);

    if (activity === null) {
      const current = await deps.imps.repairImp(imp.id);

      if (
        current?.vmId !== handle.vmId ||
        current.state !== 'running' ||
        deps.imps.isImpBusy(imp.id)
      ) {
        deps.imps.watchdog.forget(imp.id);

        return;
      }
    }

    deps.imps.watchdog.observe(imp, activity !== null);

    const tcpEstablished = activity?.tcpEstablished ?? 0;

    const decision = checkIdle(
      {
        execSessions: deps.imps.tracker.count(imp.id, 'exec'),
        proxyConnections: deps.imps.tracker.count(imp.id, 'proxy'),
        sshConnections: deps.imps.tracker.count(imp.id, 'ssh'),
        tunnelConnections: deps.imps.tracker.count(imp.id, 'tunnel'),
        tcpEstablished,
        cpuPercent,
        holdUntil: imp.holdUntil?.getTime() ?? null,
        lastActiveAt: imp.lastActiveAt.getTime(),
      },
      {
        now,
        idleTimeoutMs: deps.config.idleTimeoutS * 1000,
        cpuPercent: deps.config.idleCpuPercent,
      },
    );

    if (decision.isRequestOpen) {
      await updateImpRequest(deps.db, imp.id, new Date(now));

      return;
    }

    if (decision.activeReason !== null) {
      await updateImpActivity(deps.db, imp.id, new Date(now));

      return;
    }

    if (decision.sleep) {
      const idleS = Math.round((now - imp.lastActiveAt.getTime()) / 1000);
      const cpu = cpuPercent === null ? '?' : cpuPercent.toFixed(1);

      await deps.imps.trySleepImp(imp.id, `idle ${String(idleS)}s, cpu ${cpu}%`, {
        by: 'idle',
        seenActiveAt: imp.lastActiveAt.getTime(),
      });
    }
  };

  return {
    runCheck: async () => {
      const imps = await listImps(deps.db);

      for (const id of samples.keys()) {
        if (!imps.some((imp) => imp.id === id && imp.state === 'running')) {
          samples.delete(id);
        }
      }

      await Promise.all(imps.map((imp) => checkImp(imp)));
    },
  };
}
