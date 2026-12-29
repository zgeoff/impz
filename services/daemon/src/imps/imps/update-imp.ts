import type { Imp, ImpAttributes } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import type { ImpTurns } from '../../core/turns/create-imp-turns';
import { toHeldRecord } from '../../core/turns/to-held-record';
import { resolveImpBecomes } from '../../platform/caller/resolve-imp-becomes';
import { ImpClashError } from '../../platform/db/imp-clash-error';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { requireApprovedPlacement } from '../../platform/db/require-approved-placement';
import { updateImpSettings } from '../../platform/db/update-imp-settings';
import { buildInvalidStateError } from '../../platform/errors/build-not-found-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { requireAllowed } from '../../services/access/principal/require-allowed';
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
// against the target the access check used, before the one transaction that writes it.
export function updateImp(
  parts: UpdateImpParts,
  name: ImpTarget,
  change: ImpUpdate,
  approved: ImpAttributes,
): Promise<Imp> {
  const context = parts.context;

  return parts.turns.withImp(
    name,
    async (imp, live) => {
      requireApprovedPlacement(imp, approved);

      const vcpus = change.vcpus ?? imp.vcpus;

      if (vcpus !== imp.vcpus && imp.state !== 'stopped') {
        throw buildInvalidStateError(imp.state, ['stopped'], 'change the vCPU count of');
      }

      const cpu = resolveCpuSettings(change, imp.cpu, context.host.hostCpus);
      const becomes = resolveImpBecomes(approved, change);
      const isPlaced = change.project !== undefined || change.labels !== undefined;

      requireAllowed(live, 'manage', {
        on: 'imps',
        imps: [approved],
        becomes: isPlaced ? becomes : null,
      });

      if (becomes.project !== imp.project) {
        requireProjectImpName(imp.name, becomes.project);
        requireFreeName(context.config.https, imp.name, becomes.project, imp.servicePorts);
      }

      const setLimits = context.host.setLimits;
      const vmID = imp.vmId;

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
