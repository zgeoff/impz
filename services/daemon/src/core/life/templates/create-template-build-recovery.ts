import { rm } from 'node:fs/promises';
import invariant from 'tiny-invariant';
import { VmSurvivedError } from '../../../vm/imps-contract/vm-survived-error';
import { BUILD_JAIL_ID } from '../../../vm/storage/constants';
import type { BootTemplateDeps } from './boot-templates';
import { BuildRefusedError } from './create-template-records';

type RecoveryDeps = Pick<
  BootTemplateDeps,
  'admission' | 'cgroups' | 'dataDir' | 'probeBuildGone' | 'removeBuildJail' | 'work'
>;

export function createTemplateBuildRecovery(deps: RecoveryDeps) {
  let activeWork: string | null = null;
  let hasSurvivor = false;

  const reap = async (refuse: boolean) => {
    for (const entry of deps.work.list(deps.dataDir)) {
      const intent = entry.intent;

      if (intent === null && !entry.isBuild) {
        if (!refuse) {
          await rm(entry.work, { recursive: true, force: true });
        }

        continue;
      }

      const vmID = intent?.vmID ?? entry.group?.vmId ?? '';

      if (entry.launchUnreadable || !deps.probeBuildGone(vmID, entry.apiSocket, entry.processes)) {
        if (refuse) {
          throw new BuildRefusedError(`VM survived its template build: ${vmID}`);
        }

        continue;
      }

      if (intent !== null) {
        deps.admission.release(intent.vmID);

        await deps.removeBuildJail();
      }

      await rm(entry.work, { recursive: true, force: true });
    }
  };

  return {
    begin: (vmID: string, work: string, memoryMib: number, poolMib: number) => {
      deps.work.writeIntent(work, { vmID, memoryMib, poolMib });

      activeWork = work;
      hasSurvivor = false;
    },
    recordFailure: (work: string, error: unknown) => {
      if (error instanceof VmSurvivedError) {
        hasSurvivor = true;

        if (error.pid > 0) {
          const intent = deps.work.readIntent(work);

          invariant(intent);

          deps.work.writeIntent(work, { ...intent, pid: error.pid });
        }
      }
    },
    finishBuild: async (vmID: string, work: string, memoryMib: number, poolMib: number) => {
      const mustKeep = activeWork === work && hasSurvivor;

      activeWork = null;

      if (mustKeep) {
        deps.admission.observeSurvivor(null, vmID, poolMib, memoryMib);
      } else {
        deps.admission.release(vmID);

        await rm(work, { recursive: true, force: true });
      }
    },
    removeStale: () => (activeWork === null ? reap(false) : Promise.resolve()),
    recover: async () => {
      await reap(true);

      if (deps.cgroups.isEnforced && !deps.cgroups.probeExclusive(BUILD_JAIL_ID, null)) {
        throw new BuildRefusedError('The template build cgroup still has a process');
      }
    },
  };
}
