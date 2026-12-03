import type { OperationDefinition, OperationRunner } from '@impz/durable';
import { readOperation } from '@impz/durable';
import type { ImpDatabase } from '../../../platform/db/open-database';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { withImpTransaction } from '../../../platform/db/with-imp-transaction';
import { ArtifactCreateParamsSchema } from './artifact-create-params';
import type { ArtifactCreateParams } from './artifact-create-params';
import { ArtifactTagTakenError } from './artifact-tag-taken-error';
import { buildArtifactID } from './build-artifact-id';
import { isMovingTag } from './is-moving-tag';
import { readArtifact, readTaggedArtifact } from './read-artifact';
import { removeHold } from './remove-hold';
import { removeOperationHolder } from './remove-operation-holder';
import { toStoredTag } from './to-stored-tag';
import type { ArtifactService, CreateArtifactRequest } from './types';
import { writeHold } from './write-hold';

export interface ArtifactServiceDeps {
  readonly db: ImpDatabase;
  readonly now: () => number;

  // built with the VM runtime's runner, so the service reaches it late
  readonly findRunner: () => OperationRunner<ImpTransaction>;
  readonly createOperation: OperationDefinition<ArtifactCreateParams, ImpTransaction>;
}

export function createArtifactService(deps: Readonly<ArtifactServiceDeps>): ArtifactService {
  const runInTransaction = <T>(
    trx: ImpTransaction | undefined,
    run: (open: ImpTransaction) => Promise<T>,
  ): Promise<T> =>
    trx === undefined ? withImpTransaction(deps.db, (open) => run(open)) : run(trx);

  const requireFreeTag = async (request: CreateArtifactRequest): Promise<void> => {
    if (request.tag === undefined || isMovingTag(request.tag)) {
      return;
    }

    const stored = toStoredTag(request.tag);

    const named = await readTaggedArtifact(deps.db, request.tag);

    if (named !== undefined) {
      throw new ArtifactTagTakenError(`${stored.scope}/${stored.name}`, named.id);
    }
  };

  return {
    createArtifact: async (request) => {
      await requireFreeTag(request);

      const artifactId = buildArtifactID(request.kind, deps.now());
      const runner = deps.findRunner();

      const params = ArtifactCreateParamsSchema.parse({
        artifactId,
        kind: request.kind,
        origin: request.origin,
        parentId: request.parentId ?? null,
        source: request.source,
        meta: request.meta ?? null,
        tag: request.tag === undefined ? null : toStoredTag(request.tag),
        holder: request.holder ?? null,
      });

      const queued = await runner.start(deps.createOperation, {
        params,
        principal: 'impd',
        targetId: artifactId,
        parentId: null,
        retryKey: null,
      });

      try {
        await runner.run(queued.operationId);
      } finally {
        // the operation ends here by success, undo or failure; a restart is the startup drop's
        await removeOperationHolder(deps.db, queued.operationId);
      }

      const created = await readArtifact(deps.db, artifactId);

      if (created !== undefined) {
        return created;
      }

      const operation = await readOperation(deps.db, queued.operationId);

      throw new Error(
        `artifact ${artifactId} was not created: ${operation?.error?.message ?? 'the operation did not end'}`,
      );
    },

    holdArtifact: (id, by, trx) => runInTransaction(trx, (open) => writeHold(open, id, by)),

    releaseArtifact: (id, by, trx) => runInTransaction(trx, (open) => removeHold(open, id, by)),

    readTagged: (tag, trx) => readTaggedArtifact(trx ?? deps.db, tag),
  };
}
