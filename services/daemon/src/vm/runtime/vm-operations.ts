import type { JsonValue, Operation, OperationDefinition, OperationRunner } from '@impz/durable';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';

// What the runtime needs of impd's durable work. The runtime defines its operations, and the runner
// that runs them is built from those same definition objects, because a runner refuses any other.
export interface VmOperations {
  readonly createRunner: (
    definitions: readonly OperationDefinition<JsonValue, ImpTransaction>[],
  ) => OperationRunner<ImpTransaction>;
  readonly readOperation: (id: string) => Promise<Operation | null>;

  // impd's clock, which stamps the events that a step's write appends
  readonly now: () => number;
}
