import type { UpdateResult } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import { buildImpClashError } from '../../core/create/build-imp-clash-error';
import { requireFreeName } from '../../core/create/require-free-name';
import { requireProjectImpName } from '../../core/create/require-project-imp-name';
import { resolveCpuSettings } from '../../core/create/resolve-cpu-settings';
import type { ImpTurns } from '../../core/turns/create-imp-turns';
import { toHeldRecord } from '../../core/turns/to-held-record';
import { resolveImpBecomes } from '../../core/write-imp/resolve-imp-becomes';
import { ImpClashError } from '../../platform/db/imp-clash-error';
import type { CpuSettings } from '../../platform/db/list-imps';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { formatImpTarget } from '../../platform/db/read-imp-by-target';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import { updateImpSettings } from '../../platform/db/update-imp-settings';
import { buildInvalidStateError } from '../../platform/errors/build-not-found-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { requireImpChange } from '../../services/access/principal/require-imp-change';
import type { ImpHost, ImpVms } from './imp-context';
import type { ImpPresenter } from './imp-presenter';

export interface ImpUpdate {
  readonly cpuLimit?: number | null | undefined;
  readonly cpuWeight?: number | undefined;
  readonly vcpus?: number | undefined;
  readonly httpPort?: number | undefined;

  // null takes the imp out of its project
  readonly project?: string | null | undefined;
  readonly labels?: Readonly<Record<string, string>> | undefined;
}

// the imp, with a caller whose check answers what access decides the change on
type UpdateTarget = ImpTarget<NonNullable<Parameters<typeof requireImpChange>[0]>>;

interface UpdateImpParts {
  readonly context: ImpHost & Pick<ImpVms, 'cgroups'>;
  readonly turns: Pick<ImpTurns, 'withImp'>;
  readonly presenter: Pick<ImpPresenter, 'readApi'>;
}

// Changes an imp's settings, project and labels under its turns. The turns checks the caller's
// credential once it is held; the change is then decided again on the principal that check read,
// against the placement it holds. The transaction checks again before writing settings.
export function updateImp(
  parts: UpdateImpParts,
  name: UpdateTarget,
  change: ImpUpdate,
): Promise<UpdateResult> {
  const context = parts.context;
  const reference = formatImpTarget(name);

  return parts.turns.withImp(
    name,
    async (imp, live) => {
      const current = toImpAttributes(imp);
      const becomes = resolveImpBecomes(current, change);
      const isPlaced = change.project !== undefined || change.labels !== undefined;

      requireImpChange(live, {
        current,
        becomes: isPlaced ? becomes : null,
        reference,
        scope: 'manage',
      });

      const vcpus = change.vcpus ?? imp.vcpus;

      if (vcpus !== imp.vcpus && imp.state !== 'stopped') {
        throw buildInvalidStateError(imp.state, ['stopped'], 'change the vCPU count of');
      }

      const cpu = resolveCpuSettings(change, imp.cpu, context.host.hostCpus);

      if (becomes.project !== imp.project) {
        requireProjectImpName(imp.name, becomes.project);
        requireFreeName(context.config.https, imp.name, becomes.project, imp.servicePorts);
      }

      const caller = name.caller;

      const updated = await updateImpSettings(context.db, imp.id, {
        cpu,
        vcpus,
        httpPort: change.httpPort ?? imp.httpPort,
        ...(change.project !== undefined && { project: becomes.project }),
        ...(change.labels !== undefined && { labels: becomes.labels }),
        ...(caller !== undefined && {
          check: async (trx, row, atMs) => {
            const fresh = await caller.requireLive(trx, atMs);

            const target = toImpAttributes(row);

            requireImpChange(fresh, {
              current: target,
              becomes: isPlaced ? resolveImpBecomes(target, change) : null,
              reference,
              scope: 'manage',
            });
          },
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
        ...(await parts.presenter.readApi(toHeldRecord(imp, updated))),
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
