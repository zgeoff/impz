import { getErrorMessage } from '@impz/shared';
import { toSettledResult, toTagged } from '@zgeoff/std';
import type { ImpDatabase } from '../../platform/db/open-database';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { checkFreeName } from '../create/check-free-name';
import { checkProjectImpName } from '../create/check-project-imp-name';
import { resolveCpuSettings } from '../create/resolve-cpu-settings';
import type { CpuSettings, ImpRecord } from '../rows/list-imps';
import { updateImpSettings } from '../rows/update-imp-settings';
import { buildInvalidStateRefusal } from '../state/build-invalid-state-refusal';
import { isRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';
import type { ImpID } from '../tables/types';
import type { ImpTurns } from '../turns/create-imp-turns';
import { toHeldRecord } from '../turns/to-held-record';
import type { CallAsk, CheckAsk } from './ask';
import { formatAskedImp } from './format-asked-imp';
import { resolveImpBecomes } from './resolve-imp-becomes';
import { toImpAttributes } from './to-imp-attributes';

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
    readonly config: { readonly https: Parameters<typeof checkFreeName>[0] };
    readonly host: {
      readonly hostCpus: number;
      readonly setLimits?: (impID: string, vmID: string, cpu: CpuSettings) => Promise<void>;
    };
    readonly checkAsk: CheckAsk;
  };
  readonly turns: Pick<ImpTurns, 'withImp'>;
}

// Changes an imp's settings, project and labels under its turn. The caller's check decides on the
// imp as it is and as the change leaves it: once the call has the turn, and again in the
// transaction that writes the settings.
export function updateImp(
  parts: UpdateImpParts,
  ask: CallAsk,
  change: ImpUpdate,
): Promise<UpdatedImp | Refused> {
  const context = parts.context;

  return parts.turns.withImp(
    ask,
    async (imp) => {
      const becomes = resolveImpBecomes(toImpAttributes(imp), change);
      const vcpus = change.vcpus ?? imp.vcpus;

      if (vcpus !== imp.vcpus && imp.state !== 'stopped') {
        return buildInvalidStateRefusal(imp.state, ['stopped'], 'change the vCPU count of');
      }

      const cpu = resolveCpuSettings(change, imp.cpu, context.host.hostCpus);

      if (isRefused(cpu)) {
        return cpu;
      }

      const misplaced =
        becomes.project === imp.project
          ? null
          : (checkProjectImpName(imp.name, becomes.project) ??
            checkFreeName(context.config.https, imp.name, becomes.project, imp.servicePorts));

      if (misplaced !== null) {
        return misplaced;
      }

      const by = ask.by;

      const updated = await updateImpSettings(context.db, imp.id, {
        cpu,
        vcpus,
        httpPort: change.httpPort ?? imp.httpPort,
        ...(change.project !== undefined && { project: becomes.project }),
        ...(change.labels !== undefined && { labels: becomes.labels }),
        ...(by !== 'impd' && {
          check: (trx) =>
            context.checkAsk(toTagged<ImpID>(imp.id), by, formatAskedImp(ask, imp), trx),
        }),
      });

      if (isRefused(updated)) {
        return updated;
      }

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
