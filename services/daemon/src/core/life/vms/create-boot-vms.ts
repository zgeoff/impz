import { createLaunchGuard } from './create-launch-guard';
import type { BootVMs, VMsDependencies } from './types';

export function createBootVMs(deps: Readonly<VMsDependencies<'boots'>>): () => BootVMs {
  const guard = createLaunchGuard({ ...deps, kind: 'boot' });

  // the runtime is built after the boots, so each step reads it anew
  return () => {
    const boots = deps.findRuntime().boots;

    return {
      ...boots,
      launch: (plan, admit) =>
        guard.launch({
          impID: plan.impId,
          vmID: plan.vmId,
          isTemplate: false,
          admit,
          launch: () => boots.launch(plan),
        }),
      inspect: async (vmID) => {
        const phase = await boots.inspect(vmID);

        return guard.keepPhase(vmID, phase);
      },
      removeVM: guard.removeVM,
      runForCaller: async (boot, run) => {
        boots.setupCgroup(boot);

        try {
          return await guard.runForCaller(boot.vmId, boot.replacedVM, run);
        } finally {
          boots.forgetCgroup(boot.impId);
        }
      },
    };
  };
}
