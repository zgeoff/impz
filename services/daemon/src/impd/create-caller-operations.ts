import type { JsonValue, OperationDefinition } from '@impz/durable';
import type {
  CheckpointRestoreDeps,
  CheckpointRestores,
} from '../imp-ops/checkpoints/create-checkpoint-restores';
import type { ImpCreates } from '../imps/imps/create-imp-creates';
import type { Imps } from '../imps/imps/imp-service';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import { createCreatesLink } from './create-creates-link';
import { createRestoresLink } from './create-restores-link';

type LinkDeps = Parameters<typeof createCreatesLink>[0] & Parameters<typeof createRestoresLink>[0];

type ConnectParts = Pick<CheckpointRestoreDeps, 'db' | 'now' | 'storage' | 'artifacts'> & {
  readonly imps: Imps;
};

export interface CallerOperations {
  readonly creates: ImpCreates;
  readonly restores: CheckpointRestores;
}

interface CallerOperationLinks {
  // the operation runner takes the definitions before the imp service exists
  readonly definitions: readonly OperationDefinition<JsonValue, ImpTransaction>[];
  readonly connect: (parts: Readonly<ConnectParts>) => CallerOperations;
}

// The operations that a caller starts, whose steps run in services built from their runner
export function createCallerOperations(deps: LinkDeps): CallerOperationLinks {
  const creates = createCreatesLink(deps);
  const restores = createRestoresLink(deps);

  return {
    definitions: [creates.definition, restores.definition],
    connect: (parts) => ({
      creates: creates.connect(parts.imps),
      restores: restores.connect(parts),
    }),
  };
}
