import { readOperation } from '@impz/durable';
import type { OperationDefinition, OperationRunner } from '@impz/durable';
import * as z from 'zod';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { isArtifactHolder } from '../../vm/storage/artifacts/is-artifact-holder';
import { readArtifact } from '../../vm/storage/artifacts/read-artifact';
import type { RunPartHashes } from '../../vm/storage/artifacts/run-part-hashes';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { ArtifactSetError } from './artifact-set-error';
import { createFetchOperation } from './create-fetch-operation';
import type { FetchParams } from './create-fetch-operation';
import { createPublishOperation } from './create-publish-operation';
import type { PublishParams } from './create-publish-operation';
import { SetDescriptorSchema } from './set-descriptor-schema';
import type { ArtifactRepository, ArtifactRepositoryKind, ArtifactSets } from './types';

const FetchResultSchema = z.object({ ids: z.array(z.string()) });

export interface ArtifactSetsDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<
    StorageBackend,
    'openPart' | 'writeArtifactTree' | 'renameArtifact' | 'removeArtifact' | 'readArtifactKeys'
  >;
  readonly now: () => number;
  readonly hashParts: RunPartHashes;

  // a fetch holds the room of the files it stages before it writes the first
  readonly diskBudget: Pick<DiskBudget, 'withRoom'>;

  // The runner and the artifact service are built with the VM runtime, so the sets reach them
  // late.
  readonly findRunner: () => OperationRunner<ImpTransaction>;
  readonly findArtifacts: () => Pick<ArtifactService, 'waitForSeals'>;

  // The repositories that impd's settings configure, by kind. A set's request names a kind, so no
  // caller reaches a repository that impd does not configure, and an operation that a restart
  // resumes finds the same one.
  readonly repositories: Readonly<Partial<Record<ArtifactRepositoryKind, ArtifactRepository>>>;
}

interface ArtifactSetsStack extends ArtifactSets {
  // the operation definitions that the runner of impd needs to run, and to resume, a set
  readonly definitions: readonly [
    OperationDefinition<PublishParams, ImpTransaction>,
    OperationDefinition<FetchParams, ImpTransaction>,
  ];
}

export function createArtifactSets(deps: Readonly<ArtifactSetsDeps>): ArtifactSetsStack {
  const failures = new Map<string, Error>();

  const resolveRepository = (kind: ArtifactRepositoryKind): ArtifactRepository => {
    const repository = deps.repositories[kind];

    if (repository === undefined) {
      throw new ArtifactSetError('REPOSITORY_MISSING', `impd has no ${kind} repository`);
    }

    return repository;
  };

  const rememberFailure = (requestId: string, error: unknown): void => {
    const failure = error instanceof Error ? error : new Error(String(error));

    failures.set(requestId, failure);
  };

  const publish = createPublishOperation({
    db: deps.db,
    storage: deps.storage,
    artifacts: deps.findArtifacts,
    hashParts: deps.hashParts,
    resolveRepository,
    rememberFailure,
  });

  const fetch = createFetchOperation({
    db: deps.db,
    storage: deps.storage,
    artifacts: deps.findArtifacts,
    now: deps.now,
    diskBudget: deps.diskBudget,
    resolveRepository,
    rememberFailure,
  });

  // Runs one operation to its end and returns its result, or throws what its step threw.
  const runToEnd = async <TParams extends PublishParams | FetchParams>(
    definition: OperationDefinition<TParams, ImpTransaction>,
    params: TParams,
  ): Promise<unknown> => {
    try {
      const runner = deps.findRunner();

      const queued = await runner.start(definition, {
        params,
        principal: 'impd',
        targetId: null,
        parentId: null,
        retryKey: null,
      });

      await runner.run(queued.operationId);

      const operation = await readOperation(deps.db, queued.operationId);

      if (operation?.state === 'succeeded') {
        return operation.result;
      }

      const failure = failures.get(params.requestId);

      if (failure !== undefined) {
        throw failure;
      }

      throw new Error(
        `set ${params.name} did not finish: ${operation?.error?.message ?? 'the operation did not end'}`,
      );
    } finally {
      failures.delete(params.requestId);
    }
  };

  return {
    definitions: [publish, fetch],

    publishSet: async (request) => {
      // refuse a bad holder before the index lands, so a refused publish leaves no index behind
      if (!isArtifactHolder(request.holder)) {
        throw new ArtifactSetError('HOLD_REFUSED', `${String(request.holder)} is not a holder`);
      }

      const result = await runToEnd(publish, {
        requestId: Bun.randomUUIDv7(),
        name: request.name,
        repositoryKind: request.repository,
        artifactIds: [...request.artifactIds],
        holder: request.holder,
        annotations: { ...request.annotations },
      });

      return SetDescriptorSchema.parse(result);
    },

    fetchSet: async (request) => {
      if (!isArtifactHolder(request.holder)) {
        throw new ArtifactSetError('HOLD_REFUSED', `${String(request.holder)} is not a holder`);
      }

      const result = await runToEnd(fetch, {
        requestId: Bun.randomUUIDv7(),
        name: request.name,
        repositoryKind: request.repository,
        holder: request.holder,
        tags: request.tags,
      });

      const fetched = FetchResultSchema.parse(result);

      const artifacts = await Promise.all(fetched.ids.map((id) => readArtifact(deps.db, id)));

      return artifacts.flatMap((artifact) => (artifact === undefined ? [] : [artifact]));
    },
  };
}
