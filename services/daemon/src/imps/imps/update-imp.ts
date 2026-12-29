import type { Imp } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import type { ImpTurns } from '../../core/turns/create-imp-turns';
import { toHeldRecord } from '../../core/turns/to-held-record';
import { resolveImpBecomes } from '../../platform/caller/resolve-imp-becomes';
import { ImpClashError } from '../../platform/db/imp-clash-error';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { formatImpTarget } from '../../platform/db/read-imp-by-target';
import { requireLiveCredential } from '../../platform/db/require-live-credential';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import { updateImpSettings } from '../../platform/db/update-imp-settings';
import { buildInvalidStateError } from '../../platform/errors/build-not-found-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { requireImpChange } from '../../services/access/principal/require-imp-change';
import { buildImpClashError } from './build-imp-clash-error';
import type { ImpHost, ImpVms } from './imp-context';
import type { ImpPresenter } from './imp-presenter';
import { requireFreeName } from './require-free-name';
import { requireProjectImpName } from './require-project-imp-name';
import { resolveCpuSettings } from './resolve-cpu-settings';

export interface ImpUpdate {
  readonly cpuLimit?: number | null | undefined;
  readonly cpuWeight?: number | undefined;
  readonly vcpus?: number | undefined;
  readonly httpPort?: number | undefined;

  // null takes the imp out of its project
  readonly project?: string | null | undefined;
  readonly labels?: Readonly<Record<string, string>> | undefined;
}

interface UpdateImpParts {
  readonly context: ImpHost & Pick<ImpVms, 'cgroups'>;
  readonly turns: Pick<ImpTurns, 'withImp'>;
  readonly presenter: Pick<ImpPresenter, 'readApi'>;
}

// Changes an imp's settings, project and labels under its turns. The turns checks the caller's
// credential once it is held; the change is then decided again on the principal that check read,
// against the placement it holds. The transaction checks again before writing settings.
export function updateImp(parts: UpdateImpParts, name: ImpTarget, change: ImpUpdate): Promise<Imp> {
  const context = parts.context;
  const reference = formatImpTarget(name);

  return parts.turns.withImp(
    name,
    async (imp, live) => {
      const vcpus = change.vcpus ?? imp.vcpus;

      if (vcpus !== imp.vcpus && imp.state !== 'stopped') {
        throw buildInvalidStateError(imp.state, ['stopped'], 'change the vCPU count of');
      }

      const cpu = resolveCpuSettings(change, imp.cpu, context.host.hostCpus);
      const current = toImpAttributes(imp);
      const becomes = resolveImpBecomes(current, change);
      const isPlaced = change.project !== undefined || change.labels !== undefined;

      requireImpChange(live, {
        current,
        becomes: isPlaced ? becomes : null,
        reference,
        scope: 'manage',
      });

      if (becomes.project !== imp.project) {
        requireProjectImpName(imp.name, becomes.project);
        requireFreeName(context.config.https, imp.name, becomes.project, imp.servicePorts);
      }

      const setLimits = context.host.setLimits;
      const vmID = imp.vmId;
      const caller = name.caller;

      const runningChange =
        imp.state === 'running' &&
        (change.cpuLimit !== undefined || change.cpuWeight !== undefined);

      if (runningChange && (vmID === null || setLimits === undefined)) {
        throw new Error(`No host limits for ${imp.id}`);
      }

      const writeSettings = async () => {
        if (runningChange && vmID !== null && setLimits !== undefined) {
          await setLimits(imp.id, vmID, cpu);
        }

        return updateImpSettings(context.db, imp.id, {
          cpu,
          vcpus,
          httpPort: change.httpPort ?? imp.httpPort,
          ...(change.project !== undefined && { project: becomes.project }),
          ...(change.labels !== undefined && { labels: becomes.labels }),
          ...(caller !== undefined && {
            check: async (trx, row, atMs) => {
              const fresh = await requireLiveCredential(trx, caller, atMs);

              const target = toImpAttributes(row);

              requireImpChange(fresh, {
                current: target,
                becomes: isPlaced ? resolveImpBecomes(target, change) : null,
                reference,
                scope: 'manage',
              });
            },
          }),
        });
      };

      const updated = await writeSettings().catch(async (error: unknown) => {
        if (runningChange && vmID !== null && setLimits !== undefined) {
          const restored = await toSettledResult(setLimits(imp.id, vmID, imp.cpu));

          if (restored.status === 'rejected') {
            getImpdLogger('cgroup').warning('could not restore limits for {impId}: {error}', {
              impId: imp.id,
              error: getErrorMessage(restored.reason),
            });
          }
        }

        throw error instanceof ImpClashError
          ? buildImpClashError(error, becomes.project, imp.name)
          : error;
      });

      return parts.presenter.readApi(toHeldRecord(imp, updated));
    },
    { isSettings: true },
  );
}
