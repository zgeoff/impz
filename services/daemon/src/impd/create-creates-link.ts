import type { OperationIdSource, OperationRunner } from '@impz/durable';
import invariant from 'tiny-invariant';
import { createParkedRemovals } from '../core/life/remove/create-parked-removals';
import { createRestoreOperation } from '../core/life/restore/create-restore-operation';
import type { ImpCreates } from '../imps/imps/create-imp-creates';
import { defineCreateOperation } from '../imps/imps/create-operation';
import type { CreateOperation } from '../imps/imps/create-operation';
import type { Imps } from '../imps/imps/imp-service';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';

interface CreatesLinkDeps {
  readonly ids: OperationIdSource;
  readonly findRunner: () => OperationRunner<ImpTransaction>;
}

interface CreatesLink {
  readonly removals: ReturnType<typeof createParkedRemovals>;
  readonly definitions: readonly [
    CreateOperation,
    ReturnType<typeof createRestoreOperation>['definition'],
    ReturnType<typeof createParkedRemovals>['definition'],
  ];

  readonly connect: (imps: Pick<Imps, 'connectCreates'>) => ImpCreates;
}

// The steps of a create run in the imp service, which is built from the runner that runs them
export function createCreatesLink(deps: Readonly<CreatesLinkDeps>): CreatesLink {
  const holder: { creates: ImpCreates | null } = { creates: null };

  const definition = defineCreateOperation(() => {
    invariant(holder.creates, 'a create ran before the imp service was built');

    return holder.creates.steps;
  });

  const restores = createRestoreOperation();
  const removals = createParkedRemovals(deps);

  return {
    definitions: [definition, restores.definition, removals.definition],
    removals,
    connect: (imps) => {
      const creates = imps.connectCreates({ ...deps, definition, restores });

      holder.creates = creates;

      return creates;
    },
  };
}
