import { readOperation } from '@impz/durable';
import type { OperationDefinition, OperationRunner } from '@impz/durable';
import { match } from 'ts-pattern';
import * as z from 'zod';
import { isArtifactHolder } from '../../../core/files/artifacts/is-artifact-holder';
import { readArtifact } from '../../../core/files/artifacts/read-artifact';
import type { RunPartHashes } from '../../../core/files/artifacts/run-part-hashes';
import type { ArtifactService } from '../../../core/files/artifacts/types';
import type { ImpDatabase } from '../../../platform/db/open-database';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { withImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { DiskBudget } from '../../../vm/storage/disk-budget';
import type { StorageBackend } from '../../../vm/storage/storage-backend';
import { AnnotationsSchema } from './annotations-schema';
import { ArtifactSetError } from './artifact-set-error';
import { createFetchOperation } from './create-fetch-operation';
import { createLocalPeerRepository } from './create-local-peer-repository';
import type { PeerCall, PeerTarget } from './create-peer-repository';
import { createPublishOperation } from './create-publish-operation';
import type { PublishParams } from './create-publish-operation';
import type { FetchParams } from './fetch-params-schema';
import { removeSetIndex } from './remove-set-index';
import { SetDescriptorSchema } from './set-descriptor-schema';
import type {
  ArtifactRepository,
  ArtifactRepositoryKind,
  ArtifactSets,
  FetchRepository,
} from './types';

const FetchResultSchema = z.object({
  ids: z.array(z.string()),
  annotations: AnnotationsSchema.default({}),
});

export interface ArtifactSetsDeps {
  readonly db: ImpDatabase;

  // the most artifacts that a bounded fetch takes, in place of the 64 of production
  readonly maxBoundedManifests?: number;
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

  // The registry that impd's setting configures. A set's request names a kind, so no caller
  // reaches a repository that impd does not configure, and an operation that a restart resumes
  // finds the same one. The `peer` of a publish is this host's own store, built here.
  readonly repositories: Readonly<{ registry?: ArtifactRepository }>;

  // reads another host's store, for the fetch of a set that a peer sent
  readonly connectPeer: (target: PeerTarget) => ArtifactRepository;

  // the address, the signing issuer and the plaintext ticket of a send that a peer holds, from
  // this host's own record of it and of its trust
  readonly readPeerCall: (ticketId: string) => Promise<PeerCall>;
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

  // The fetches whose caller holds their room. Kept in memory and never in the params, so a fetch
  // that a restart reruns, whose caller's hold is gone, holds its own room.
  const heldRooms = new Set<string>();

  const local = createLocalPeerRepository({ db: deps.db, now: deps.now });

  const requireRegistry = (): ArtifactRepository => {
    const repository = deps.repositories.registry;

    if (repository === undefined) {
      throw new ArtifactSetError('REPOSITORY_MISSING', 'impd has no registry repository');
    }

    return repository;
  };

  const resolvePublishRepository = (kind: ArtifactRepositoryKind): ArtifactRepository =>
    kind === 'peer' ? local : requireRegistry();

  const resolveFetchRepository = (target: FetchRepository): ArtifactRepository =>
    match(target)
      .with({ kind: 'registry' }, requireRegistry)
      .with({ kind: 'peer' }, (peer) =>
        deps.connectPeer({
          issuer: peer.issuer,
          resolve: async () => {
            const call = await deps.readPeerCall(peer.ticketId);

            if (call.url !== peer.url || call.issuer !== peer.issuer) {
              throw new ArtifactSetError(
                'REPOSITORY_MISSING',
                `the sender of set ticket ${peer.ticketId} is no longer at the address that the fetch began with`,
              );
            }

            return call;
          },
        }),
      )
      .exhaustive();

  const rememberFailure = (requestId: string, error: unknown): void => {
    const failure = error instanceof Error ? error : new Error(String(error));

    failures.set(requestId, failure);
  };

  const publish = createPublishOperation({
    db: deps.db,
    storage: deps.storage,
    artifacts: deps.findArtifacts,
    hashParts: deps.hashParts,
    resolveRepository: resolvePublishRepository,
    rememberFailure,
  });

  const fetch = createFetchOperation({
    db: deps.db,
    storage: deps.storage,
    artifacts: deps.findArtifacts,
    now: deps.now,
    diskBudget: deps.diskBudget,
    isRoomHeld: (requestId) => heldRooms.has(requestId),
    resolveRepository: resolveFetchRepository,
    rememberFailure,
    ...(deps.maxBoundedManifests !== undefined && {
      maxBoundedManifests: deps.maxBoundedManifests,
    }),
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
        streamIds: [...(request.streamIds ?? [])],
      });

      return SetDescriptorSchema.parse(result);
    },

    releaseSet: (name, connection) =>
      connection === undefined
        ? withImpTransaction(deps.db, (trx) => removeSetIndex(trx, name))
        : removeSetIndex(connection, name),

    fetchSet: async (request) => {
      if (!isArtifactHolder(request.holder)) {
        throw new ArtifactSetError('HOLD_REFUSED', `${String(request.holder)} is not a holder`);
      }

      const requestId = Bun.randomUUIDv7();

      if (request.isRoomHeld === true) {
        heldRooms.add(requestId);
      }

      const result = await runToEnd(fetch, {
        requestId,
        name: request.name,
        repository: request.repository,
        holder: request.holder,
        tags: request.tags,
        maxBytes: request.maxBytes ?? null,
        roomBytes: request.roomBytes ?? null,
        stream: request.stream ?? null,
        history: request.history ?? null,
        indexDigest: request.indexDigest ?? null,
      }).finally(() => {
        heldRooms.delete(requestId);
      });

      const fetched = FetchResultSchema.parse(result);

      const artifacts = await Promise.all(fetched.ids.map((id) => readArtifact(deps.db, id)));

      return {
        artifacts: artifacts.flatMap((artifact) => (artifact === undefined ? [] : [artifact])),
        annotations: fetched.annotations,
      };
    },
  };
}
