import type { OperationRunner } from '@impz/durable';
import { OperationStepError } from '@impz/durable';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { BootParams } from './boot-params';
import { RESTORE_BOOT_KIND } from './boot-params';
import type { BootOperation } from './create-boot-operation';
import type { BootParent } from './types';

// A parent admits exactly one launch. After a restart, a queued launch has lost admission and a
// started launch may already have used it. Neither may spawn a guest in the new process.
export function createRestoreBoot(boot: BootOperation['definition'], admitted: Set<string>) {
  const definition: BootOperation['definition'] = {
    ...boot,
    kind: RESTORE_BOOT_KIND,
    steps: boot.steps.map((step) => {
      if (step.name !== 'launch') {
        return step;
      }

      return {
        ...step,
        onRestart: 'fail',
        resolve: null,
        run: async (ctx) => {
          const params = boot.parseParams(ctx.params);

          if (!admitted.delete(params.vmId)) {
            throw new OperationStepError(
              'admission_lost',
              'impd stopped before the admitted boot launched',
            );
          }

          const result = await step.run(ctx);

          return result;
        },
      };
    }),
  };

  return {
    definition,
    start: (runner: OperationRunner<ImpTransaction>, params: BootParams, parent?: BootParent) => {
      if (parent !== undefined) {
        admitted.add(params.vmId);
      }

      const operation = parent === undefined ? boot : definition;

      return runner.start(operation, {
        params,
        principal: 'impd',
        targetId: params.impId,
        parentId: parent?.operationId ?? null,
        ...(parent !== undefined && {
          parentStep: { name: parent.step, record: { vmId: params.vmId } },
        }),
        retryKey: null,
      });
    },
  };
}
