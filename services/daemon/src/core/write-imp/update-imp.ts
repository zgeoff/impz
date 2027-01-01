import { getErrorMessage } from '@impz/shared';
import { toSettledResult, toTagged } from '@zgeoff/std';
import { ImpClashError } from '../../platform/db/imp-clash-error';
import type { CpuSettings, ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { formatImpTarget } from '../../platform/db/read-imp-by-target';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import { updateImpSettings } from '../../platform/db/update-imp-settings';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildImpClashError } from '../create/build-imp-clash-error';
import { requireFreeName } from '../create/require-free-name';
import { requireProjectImpName } from '../create/require-project-imp-name';
import { resolveCpuSettings } from '../create/resolve-cpu-settings';
import { buildInvalidStateError } from '../state/build-invalid-state-error';
import type { ImpID } from '../tables/types';
import type { ImpTurns } from '../turns/create-imp-turns';
import { toHeldRecord } from '../turns/to-held-record';
import type { CheckedTarget, RequireCheck } from './ask';
import { resolveImpBecomes } from './resolve-imp-becomes';

export interface ImpUpdate {
  readonly cpuLimit?: number | null | undefined;
  readonly cpuWeight?: number | undefined;
  readonly vcpus?: number | undefined;
  readonly httpPort?: number | undefined;

  // null takes the imp out of its project
  readonly project?: string | null | undefined;
  readonly labels?: Readonly<Record<string, string>> | undefined;
}

export interface UpdatedImp {
  readonly imp: ImpRecord;

  // says which setting impd saved and could not apply to the VM that runs
  readonly warning?: string;
}

interface UpdateImpParts {
  readonly context: {
    readonly db: ImpDatabase;
    readonly config: { readonly https: Parameters<typeof requireFreeName>[0] };
    readonly host: {
      readonly hostCpus: number;
      readonly setLimits?: (impID: string, vmID: string, cpu: CpuSettings) => Promise<void>;
    };
    readonly requireCheck: RequireCheck;
  };
  readonly turns: Pick<ImpTurns, 'withImp'>;
}

// Changes an imp's settings, project and labels under its turn. The target's check decides on the
// imp as it is and as the change leaves it: once the call has the turn, and again in the
// transaction that writes the settings.
export function updateImp(
  parts: UpdateImpParts,
  target: CheckedTarget,
  change: ImpUpdate,
): Promise<UpdatedImp> {
  const context = parts.context;

  return parts.turns.withImp(
    target,
    async (imp) => {
      const becomes = resolveImpBecomes(toImpAttributes(imp), change);
      const vcpus = change.vcpus ?? imp.vcpus;

      if (vcpus !== imp.vcpus && imp.state !== 'stopped') {
        throw buildInvalidStateError(imp.state, ['stopped'], 'change the vCPU count of');
      }

      const cpu = resolveCpuSettings(change, imp.cpu, context.host.hostCpus);

      if (becomes.project !== imp.project) {
        requireProjectImpName(imp.name, becomes.project);
        requireFreeName(context.config.https, imp.name, becomes.project, imp.servicePorts);
      }

      const by = target.by;

      const updated = await updateImpSettings(context.db, imp.id, {
        cpu,
        vcpus,
        httpPort: change.httpPort ?? imp.httpPort,
        ...(change.project !== undefined && { project: becomes.project }),
        ...(change.labels !== undefined && { labels: becomes.labels }),
        ...(by !== undefined && {
          check: (trx) =>
            context.requireCheck(toTagged<ImpID>(imp.id), by, formatImpTarget(target), trx),
        }),
      }).catch((error: unknown) => {
        throw error instanceof ImpClashError
          ? buildImpClashError(error, becomes.project, imp.name)
          : error;
      });

      const warning =
        imp.state === 'running' && (change.cpuLimit !== undefined || change.cpuWeight !== undefined)
          ? await applyCpuLimits(context.host.setLimits, imp.id, imp.vmId, updated.cpu)
          : undefined;

      return {
        imp: toHeldRecord(imp, updated),
        ...(warning !== undefined && { warning }),
      };
    },
    { isSettings: true },
  );
}

async function applyCpuLimits(
  setLimits: UpdateImpParts['context']['host']['setLimits'],
  impId: string,
  vmID: string | null,
  cpu: CpuSettings,
): Promise<string | undefined> {
  const applied = await toSettledResult(
    Promise.try(() => {
      if (setLimits === undefined || vmID === null) {
        throw new Error('No host limits for the running VM');
      }

      return setLimits(impId, vmID, cpu);
    }),
  );

  if (applied.status === 'rejected') {
    getImpdLogger('cgroup').warning('could not apply CPU settings for {impId}: {error}', {
      impId,
      error: getErrorMessage(applied.reason),
    });

    return 'CPU settings were saved but could not be applied to the running VM. The next start applies them.';
  }

  return undefined;
}
