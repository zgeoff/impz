import type { OperationDefinition, OperationRunner } from '@impz/durable';
import { readOperation } from '@impz/durable';
import type { ImpDatabase } from '../../../platform/db/open-database';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { withImpTransaction } from '../../../platform/db/with-imp-transaction';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { StorageBackend } from '../storage-backend';
import { ArtifactCreateParamsSchema } from './artifact-create-params-schema';
import { buildArtifactID } from './build-artifact-id';
import { commitStagedArtifact } from './commit-staged-artifact';
import type { ArtifactSealer } from './create-artifact-sealer';
import { isArtifactHolder } from './is-artifact-holder';
import { pickTagWrite } from './pick-tag-write';
import { readArtifact } from './read-artifact';
import { readArtifactFiles } from './read-artifact-files';
import { readTaggedArtifact } from './read-tagged-artifact';
import { removeHold } from './remove-hold';
import { removeOperationHolder } from './remove-operation-holder';
import { toStoredTag } from './to-stored-tag';
import type {
  ArtifactCreateParams,
  ArtifactRefusal,
  ArtifactService,
  CreateArtifactRequest,
} from './types';
import { waitForArtifactSeals } from './wait-for-artifact-seals';
import { writeHold } from './write-hold';

export interface ArtifactServiceDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'renameArtifact' | 'openPart' | 'readPartState'>;
  readonly now: () => number;
  readonly publishingKeys: Set<string>;

  // built with the VM runtime's runner, so the service reaches it late
  readonly findRunner: () => OperationRunner<ImpTransaction>;
  readonly createOperation: OperationDefinition<ArtifactCreateParams, ImpTransaction>;
  readonly markLive: (artifactId: string) => void;
  readonly forgetLive: (artifactId: string) => void;

  readonly sealer: Pick<ArtifactSealer, 'demandSeals' | 'subscribe'>;

  // wakes the seal reconciler, which the runner holds and the service reaches late
  readonly triggerSeal: () => void;

  // the refusal that the operation's failed write hit, if any
  readonly takeRefusal: (artifactId: string) => ArtifactRefusal | null;

  // the error that the operation's capture threw, if any
  readonly takeFailure: (artifactId: string) => unknown;
}

export function createArtifactService(deps: Readonly<ArtifactServiceDeps>): ArtifactService {
  const logger = getImpdLogger('artifact');

  const runInTransaction = <T>(
    trx: ImpTransaction | undefined,
    run: (open: ImpTransaction) => Promise<T>,
  ): Promise<T> =>
    trx === undefined ? withImpTransaction(deps.db, (open) => run(open)) : run(trx);

  const readTagRefusal = async (
    request: CreateArtifactRequest,
  ): Promise<ArtifactRefusal | null> => {
    if (request.tag === undefined) {
      return null;
    }

    const stored = toStoredTag(request.tag);

    const named = await deps.db
      .selectFrom('artifact_tags')
      .leftJoin('artifacts', 'artifacts.id', 'artifact_tags.artifact_id')
      .select(['artifact_tags.artifact_id', 'artifact_tags.alias_of', 'artifacts.kind'])
      .where('artifact_tags.scope', '=', stored.scope)
      .where('artifact_tags.name', '=', stored.name)
      .executeTakeFirst();

    const write = pickTagWrite({
      tag: request.tag,
      kind: request.kind,
      artifactId: null,
      namedId: named?.artifact_id ?? null,
      namedKind: named?.kind ?? null,
      isAlias: named !== undefined && named.alias_of !== null,
    });

    return write.kind === 'refuse' ? write.refusal : null;
  };

  const createArtifact: ArtifactService['createArtifact'] = async (request) => {
    const tagRefusal = await readTagRefusal(request);

    const earlyRefusal = tagRefusal ?? pickHolderRefusal(request);

    if (earlyRefusal !== null) {
      logger.info('refused to create a {kind} artifact: {code}', {
        kind: request.kind,
        code: earlyRefusal.code,
      });

      return { kind: 'refused', refusal: earlyRefusal };
    }

    const artifactId = buildArtifactID(request.kind, deps.now());

    const params = ArtifactCreateParamsSchema.parse({
      artifactId,
      kind: request.kind,
      origin: request.origin,
      parentId: request.parentId ?? null,
      source: {
        ...request.source,
        ...(request.source.kind === 'tar' && { config: request.source.config ?? null }),
      },
      meta: request.meta ?? null,
      configPath: request.configPath ?? null,
      sourceDigest: request.sourceDigest ?? null,
      createdAtMs: request.createdAtMs ?? null,
      tag:
        request.tag === undefined
          ? null
          : { ...toStoredTag(request.tag), ref: request.tagRef ?? null },
      holder: request.holder ?? null,
    });

    // before the operation queues, which starts its capture at once
    deps.markLive(artifactId);

    try {
      const runner = deps.findRunner();

      const queued = await runner.start(deps.createOperation, {
        params,
        principal: 'impd',
        targetId: artifactId,
        parentId: null,
        retryKey: null,
      });

      await runner.run(queued.operationId);

      const operation = await readOperation(deps.db, queued.operationId);

      if (operation?.state === 'succeeded') {
        return await readCreated(artifactId, queued.operationId);
      }

      // a hold that the operation's own write refused, such as a tag that another artifact took
      // while the capture ran
      const lateRefusal = deps.takeRefusal(artifactId);

      if (lateRefusal !== null) {
        logger.info('refused to create artifact {artifactId}: {code}', {
          artifactId,
          code: lateRefusal.code,
        });

        return { kind: 'refused', refusal: lateRefusal };
      }

      logger.warning('artifact {artifactId} was not created: {message}', {
        artifactId,
        message: operation?.error?.message ?? 'the operation did not end',
      });

      const failure = deps.takeFailure(artifactId);

      if (failure instanceof Error) {
        throw failure;
      }

      throw new Error(
        `artifact ${artifactId} was not created: ${operation?.error?.message ?? 'the operation did not end'}`,
      );
    } finally {
      deps.forgetLive(artifactId);
    }
  };

  // The operation holder keeps the row until it is read, then the service drops it: after that the
  // row has the caller's tag or holder or none.
  const readCreated = async (
    artifactId: string,
    operationId: string,
  ): ReturnType<ArtifactService['createArtifact']> => {
    const artifact = await readArtifact(deps.db, artifactId);

    if (artifact === undefined) {
      throw new Error(`artifact ${artifactId} was created and is gone`);
    }

    await removeOperationHolder(deps.db, operationId);

    logger.info('created {kind} artifact {artifactId}', { kind: artifact.kind, artifactId });

    return { kind: 'created', artifact };
  };

  return {
    createArtifact,

    commitStaged: (request) =>
      commitStagedArtifact(
        {
          db: deps.db,
          storage: deps.storage,
          now: deps.now,
          publishingKeys: deps.publishingKeys,
        },
        request,
      ),

    holdArtifact: async (id, by, trx) => {
      const result = await runInTransaction(trx, (open) => writeHold(open, id, by));

      if (result.kind === 'refused') {
        logger.info('refused to hold artifact {artifactId}: {code}', {
          artifactId: id,
          code: result.refusal.code,
        });
      } else {
        logger.info('held artifact {artifactId}', { artifactId: id });
      }

      return result;
    },

    releaseArtifact: async (id, by, trx) => {
      await runInTransaction(trx, (open) => removeHold(open, id, by));

      logger.info('released a hold on artifact {artifactId}', { artifactId: id });
    },

    checkFiles: () => readArtifactFiles({ db: deps.db, storage: deps.storage }),

    readTagged: (tag, trx) => readTaggedArtifact(trx ?? deps.db, tag),

    waitForSeals: (ids, signal) =>
      waitForArtifactSeals(
        { db: deps.db, sealer: deps.sealer, triggerSeal: deps.triggerSeal },
        ids,
        signal,
      ),
  };
}

function pickHolderRefusal(request: Readonly<CreateArtifactRequest>): ArtifactRefusal | null {
  return request.holder === undefined || isArtifactHolder(request.holder)
    ? null
    : { code: 'ARTIFACT_HOLDER_INVALID', holder: request.holder };
}
