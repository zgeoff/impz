import type { OperationIdSource, OperationRunner } from '@impz/durable';
import invariant from 'tiny-invariant';
import { createCheckpointRestores } from '../imp-ops/checkpoints/create-checkpoint-restores';
import type {
  CheckpointRestoreDeps,
  CheckpointRestores,
} from '../imp-ops/checkpoints/create-checkpoint-restores';
import { defineRestoreOperation } from '../imp-ops/checkpoints/define-restore-operation';
import type { RestoreOperation } from '../imp-ops/checkpoints/define-restore-operation';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';

interface RestoresLinkDeps {
  readonly ids: OperationIdSource;
  readonly findRunner: () => OperationRunner<ImpTransaction>;
}

interface RestoresLink {
  // the operation runner takes the definition before the imp service exists
  readonly definition: RestoreOperation;
  readonly connect: (
    parts: Omit<CheckpointRestoreDeps, 'definition' | 'ids' | 'findRunner'>,
  ) => CheckpointRestores;
}

// The steps of a restore call the imp service, which is built from the runner that runs them
export function createRestoresLink(deps: Readonly<RestoresLinkDeps>): RestoresLink {
  const holder: { restores: CheckpointRestores | null } = { restores: null };

  const definition = defineRestoreOperation(() => {
    invariant(holder.restores, 'a restore ran before the imp service was built');

    return holder.restores.steps;
  });

  return {
    definition,
    connect: (parts) => {
      const restores = createCheckpointRestores({ ...parts, ...deps, definition });

      holder.restores = restores;

      return restores;
    },
  };
}
