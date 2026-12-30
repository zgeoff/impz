import { rm } from 'node:fs/promises';
import invariant from 'tiny-invariant';
import { VmSurvivedError } from '../imps-contract/vm-survived-error';
import { BUILD_JAIL_ID } from '../storage/constants';
import type { BootTemplateDeps } from './boot-templates';
import { BuildRefusedError } from './create-template-records';
import {
  listTemplateWork,
  readTemplateBuildIntent,
  writeTemplateBuildIntent,
} from './list-template-work';

type RecoveryDeps = Pick<
  BootTemplateDeps,
  'admission' | 'cgroups' | 'dataDir' | 'probeBuildGone' | 'removeBuildJail'
>;

export function createTemplateBuildRecovery(deps: RecoveryDeps) {
  let activeWork: string | null = null;
  let hasSurvivor = false;

  const reap = async (refuse: boolean) => {
    for (const entry of listTemplateWork(deps.dataDir)) {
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
      writeTemplateBuildIntent(work, { vmID, memoryMib, poolMib });

      activeWork = work;
      hasSurvivor = false;
    },
    recordFailure: (work: string, error: unknown) => {
      if (error instanceof VmSurvivedError) {
        hasSurvivor = true;

        if (error.pid > 0) {
          const intent = readTemplateBuildIntent(work);

          invariant(intent);
          writeTemplateBuildIntent(work, { ...intent, pid: error.pid });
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
