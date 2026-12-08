import type { Jails, ScratchFile } from './create-jails';
import { buildFirecrackerCommand } from './start-firecracker';
import type { LaunchPlan } from './types';

// The command that starts the VM: the jailer's, once the jail holds the files the VM opens, or
// Firecracker's own in a run directory swept clean.
export async function setupLaunchCommand(
  jails: Pick<Jails, 'prepare' | 'sweepRunDir'>,
  plan: Readonly<LaunchPlan>,
): Promise<readonly string[]> {
  if (plan.jail !== null) {
    return jails.prepare({
      impId: plan.paths.impId,
      user: plan.jail,
      paths: plan.paths,
      readOnlyFiles: plan.readOnlyFiles,
      scratchFiles: listScratchFiles(plan),
      isDiskLate: plan.template !== undefined,
      netns: plan.netns ?? null,
    });
  }

  await jails.sweepRunDir(plan.paths);

  return buildFirecrackerCommand(plan.firecrackerBin, plan.paths.apiSocket);
}

// The empty drive files that a jail holds where a restored memory names a drive that is not the
// imp's: another imp's disk for a memory fork, the template's placeholder for a boot template.
function listScratchFiles(plan: Readonly<LaunchPlan>): readonly ScratchFile[] {
  if (plan.template !== undefined) {
    const placeholder = plan.template.placeholderPath;

    return [{ path: placeholder, sizeFrom: placeholder }];
  }

  return plan.scratchDisk === undefined ? [] : [plan.scratchDisk];
}
