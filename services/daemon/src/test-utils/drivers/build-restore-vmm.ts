import { buildStubVmm } from '@impz/testing/stand-in/vm/build-stub-vmm';
import type { StubVmRunner } from '@impz/testing/stand-in/vm/build-stub-vmm';
import type { buildKillPoints } from '../platform/build-kill-points';

export function buildRestoreVmm(
  wrap: ReturnType<typeof buildKillPoints>['wrapCall'],
  attempt: (id: string) => void,
) {
  const vmm = buildStubVmm();
  const start = vmm.startGeneration;

  vmm.startGeneration = () => {
    const runner = start();

    const wrapped: StubVmRunner = {
      ...runner,
      launch: (plan) =>
        wrap('launch', () => {
          attempt(plan.vmId);

          return runner.launch(plan);
        }),
      configureBoot: (...args) => wrap('configureBoot', () => runner.configureBoot(...args)),
      resume: (...args) => wrap('resume', () => runner.resume(...args)),
      waitForGuest: (...args) => wrap('waitForGuest', () => runner.waitForGuest(...args)),
      stopVm: (...args) => wrap('stopGroup', () => runner.stopVm(...args)),
    };

    return wrapped;
  };

  return vmm;
}
