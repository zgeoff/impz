import type { Imps } from '../../imps/imps/imp-service';
import { updateImpActivity, updateImpRequest } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpOpsConfig } from '../imp-ops-config';
import { checkIdle } from './check-idle';

interface IdleDeps {
  readonly config: Pick<ImpOpsConfig, 'idleTimeoutS' | 'idleCpuPercent'>;
  readonly db: ImpDatabase;
  readonly imps: Pick<Imps, 'tracker' | 'trySleepImp'>;
}

export interface IdleLoop {
  readonly runCheck: () => Promise<void>;
}

export function createIdleLoop(deps: IdleDeps) {
  const samples = new Map<string, { vmId: string | null; cpuMs: number; atMs: number }>();

  const readCpuPercent = (imp: ImpRecord, cpuMs: number | null, now: number): number | null => {
    const previous = samples.get(imp.id);

    if (cpuMs === null) {
      samples.delete(imp.id);

      return null;
    }

    samples.set(imp.id, { vmId: imp.vmId, cpuMs, atMs: now });

    if (previous?.vmId !== imp.vmId || now <= previous.atMs) {
      return null;
    }

    return ((cpuMs - previous.cpuMs) / (now - previous.atMs)) * 100;
  };

  const follow = async (
    imp: ImpRecord,
    cpuMs: number | null,
    tcpEstablished: number | null,
    now: number,
  ): Promise<void> => {
    const cpuPercent = readCpuPercent(imp, cpuMs, now);

    const decision = checkIdle(
      {
        execSessions: deps.imps.tracker.count(imp.id, 'exec'),
        proxyConnections: deps.imps.tracker.count(imp.id, 'proxy'),
        sshConnections: deps.imps.tracker.count(imp.id, 'ssh'),
        tunnelConnections: deps.imps.tracker.count(imp.id, 'tunnel'),
        tcpEstablished: tcpEstablished ?? 0,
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
    follow,
    forget: (id: string) => {
      samples.delete(id);
    },
  };
}
