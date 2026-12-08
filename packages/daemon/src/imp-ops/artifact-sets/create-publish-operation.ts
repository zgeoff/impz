import { defineOperation, readOpenOperations, readOperation, toCanonicalJson } from '@impz/durable';
import type { Operation, OperationDefinition } from '@impz/durable';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import type { ImpDatabase, ImpQueries } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildArtifactManifest } from '../../vm/storage/artifacts/build-artifact-manifest';
import { buildOperationHolder } from '../../vm/storage/artifacts/build-operation-holder';
import { removeOperationHolder } from '../../vm/storage/artifacts/remove-operation-holder';
import type { RunPartHashes } from '../../vm/storage/artifacts/run-part-hashes';
import { toArtifact } from '../../vm/storage/artifacts/to-artifact';
import type { Artifact, ArtifactService } from '../../vm/storage/artifacts/types';
import { writeHolder } from '../../vm/storage/artifacts/write-holder';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { ArtifactSetError } from './artifact-set-error';
import { buildArtifactIndex } from './build-artifact-index';
import { buildIndexText } from './build-index-text';
import { collectParentsFirst } from './collect-parents-first';
import {
  ANNOTATION_ARTIFACT_ID,
  ANNOTATION_ARTIFACT_KIND,
  ANNOTATION_ARTIFACT_TAGS,
  ARTIFACT_PUBLISH_KIND,
  INDEX_PROBE_TIMEOUT_MS,
} from './constants';
import { pickHolderConflict } from './pick-holder-conflict';
import { pickIndexProbe } from './pick-index-probe';
import { putBlobIfMissing } from './put-blob-if-missing';
import { toPartMediaType } from './to-part-media-type';
import { toSha256Digest } from './to-sha256-digest';
import { toTextStream } from './to-text-stream';
import type { ArtifactRepository, ArtifactRepositoryKind } from './types';
import { UploadResultSchema } from './upload-result-schema';

const PublishParamsSchema = z.object({
  requestId: z.string(),
  name: z.string(),
  repositoryKind: z.enum(['peer', 'registry']),
  artifactIds: z.array(z.string()),
  holder: z.string(),
  annotations: z.record(z.string(), z.string()),
});

export type PublishParams = z.infer<typeof PublishParamsSchema>;

// the artifacts that lacked the caller's holder when the hold step read them
const HoldUndoSchema = z.object({ added: z.array(z.string()) });

interface PlannedHold {
  readonly artifactIds: readonly string[];
  readonly added: readonly string[];
}

interface PublishOperationDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'openPart'>;
  readonly artifacts: () => Pick<ArtifactService, 'waitForSeals'>;
  readonly hashParts: RunPartHashes;
  readonly resolveRepository: (kind: ArtifactRepositoryKind) => ArtifactRepository;

  // keeps the error that a step threw, for the caller in this process to rethrow
  readonly rememberFailure: (requestId: string, error: unknown) => void;
}

export function createPublishOperation(
  deps: Readonly<PublishOperationDeps>,
): OperationDefinition<PublishParams, ImpTransaction> {
  const logger = getImpdLogger('artifact');

  const guard = async <T>(requestId: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      deps.rememberFailure(requestId, error);
      throw error;
    }
  };

  // the requested artifacts and their parents, each after its parent
  const readClosure = async (ids: readonly string[]): Promise<Artifact[]> => {
    const found = new Map<string, Artifact>();

    let pending = [...ids];

    while (pending.length > 0) {
      const rows = await deps.db
        .selectFrom('artifacts')
        .selectAll()
        .where('id', 'in', pending)
        .execute();

      for (const id of pending) {
        if (!rows.some((row) => row.id === id)) {
          throw new ArtifactSetError('HOLD_REFUSED', `artifact ${id} is missing`);
        }
      }

      const artifacts = rows.map((row) => toArtifact(row));

      for (const artifact of artifacts) {
        found.set(artifact.id, artifact);
      }

      pending = artifacts.flatMap((artifact) =>
        artifact.parentId === null || found.has(artifact.parentId) ? [] : [artifact.parentId],
      );
    }

    return collectParentsFirst([...found.values()]);
  };

  const readTags = (artifactId: string): Promise<{ scope: string; name: string }[]> =>
    deps.db
      .selectFrom('artifact_tags')
      .select(['scope', 'name'])
      .where('artifact_id', '=', artifactId)
      .where('alias_of', 'is', null)
      .orderBy('scope')
      .orderBy('name')
      .execute();

  const uploadArtifact = async (
    repository: ArtifactRepository,
    artifact: Artifact,
    parentDigest: string | null,
    signal: AbortSignal,
  ) => {
    invariant(artifact.digest !== null, `artifact ${artifact.id} is sealed`);

    const paths = await Promise.all(
      artifact.parts.map((part) => deps.storage.openPart(artifact.storageKey, part)),
    );

    const hashes = await deps.hashParts(paths, signal);

    const built = buildArtifactManifest({
      kind: artifact.kind,
      parts: artifact.parts.map((part, index) => {
        const hash = hashes[index];

        invariant(hash !== undefined, `the hash of part ${part} is missing`);

        return { part, ...hash };
      }),
      parentDigest,
      meta: artifact.meta,
    });

    if (built.digest !== artifact.digest) {
      throw new ArtifactSetError(
        'ARTIFACT_CHANGED',
        `artifact ${artifact.id} no longer matches its digest ${artifact.digest}`,
      );
    }

    await putBlobIfMissing(
      repository,
      {
        mediaType: 'application/vnd.impz.artifact.config.v1+json',
        digest: built.configDigest,
        sizeBytes: Buffer.byteLength(built.config),
      },
      () => toTextStream(built.config),
      signal,
    );

    for (const [index, part] of artifact.parts.entries()) {
      const hash = hashes[index];
      const path = paths[index];

      invariant(hash !== undefined && path !== undefined, `part ${part} is missing`);

      await putBlobIfMissing(
        repository,
        {
          mediaType: toPartMediaType(part),
          digest: `sha256:${hash.sha256}`,
          sizeBytes: hash.sizeBytes,
        },
        () => Bun.file(path).stream(),
        signal,
      );
    }

    const size = Buffer.byteLength(built.manifest);

    await putBlobIfMissing(
      repository,
      {
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        digest: built.digest,
        sizeBytes: size,
      },
      () => toTextStream(built.manifest),
      signal,
    );

    const tags = await readTags(artifact.id);

    return {
      id: artifact.id,
      digest: built.digest,
      size,
      artifactType: `application/vnd.impz.${artifact.kind}.v1`,
      annotations: {
        [ANNOTATION_ARTIFACT_ID]: artifact.id,
        [ANNOTATION_ARTIFACT_KIND]: artifact.kind,
        [ANNOTATION_ARTIFACT_TAGS]: toCanonicalJson(tags),
      },
    };
  };

  // Both holders on every artifact of the closure, in the hold step's commit. The rows of the
  // caller's holder that this writes are the ones the undo record names.
  const writeHolds = async (
    trx: ImpTransaction,
    operationId: string,
    params: PublishParams,
    hold: PlannedHold,
  ): Promise<void> => {
    const open = await readOpenOperations(trx, { kind: ARTIFACT_PUBLISH_KIND });

    const conflict = pickHolderConflict(open, { operationId, holder: params.holder });

    if (conflict !== null) {
      throw new ArtifactSetError(
        'HOLD_REFUSED',
        `publish ${conflict.id} holds ${params.holder} until it ends`,
      );
    }

    const missing = await readMissingHolder(trx, hold.artifactIds, params.holder);

    if (missing.join('\n') !== hold.added.join('\n')) {
      throw new ArtifactSetError(
        'HOLD_REFUSED',
        `the holder ${params.holder} changed on the artifacts while the publish held them`,
      );
    }

    for (const artifactId of hold.artifactIds) {
      for (const holder of [buildOperationHolder(operationId), params.holder]) {
        const held = await writeHolder(trx, artifactId, holder);

        if (held.kind === 'refused') {
          throw new ArtifactSetError(
            'HOLD_REFUSED',
            `artifact ${artifactId} cannot be published: ${held.refusal.code}`,
          );
        }
      }
    }
  };

  // whether the index of this publish is in its repository; throws when no one can tell
  const probeIndexWritten = async (
    operation: Operation,
    params: PublishParams,
  ): Promise<boolean> => {
    const probe = pickIndexProbe(operation.steps);

    if (probe.kind !== 'read') {
      return probe.kind === 'written';
    }

    const repository = deps.resolveRepository(params.repositoryKind);

    const stored = await repository.readIndex(
      params.name,
      AbortSignal.timeout(INDEX_PROBE_TIMEOUT_MS),
    );

    return stored !== undefined && toSha256Digest(buildIndexText(stored)) === probe.digest;
  };

  return defineOperation<PublishParams, ImpTransaction>({
    kind: ARTIFACT_PUBLISH_KIND,
    parseParams: (value) => PublishParamsSchema.parse(value),
    steps: {
      // Every artifact that the set names, parents included, gets the operation's holder and the
      // caller's, before any byte leaves the host. The caller's holder outlives a publish that
      // succeeds.
      hold: {
        onRestart: 'rerun',
        run: (ctx) =>
          guard(ctx.params.requestId, async () => {
            const closure = await readClosure(ctx.params.artifactIds);

            const artifactIds = closure.map((artifact) => artifact.id);

            const added = await readMissingHolder(deps.db, artifactIds, ctx.params.holder);

            await ctx.writeUndo({ added });

            return {
              write: (trx) =>
                guard(ctx.params.requestId, () =>
                  writeHolds(trx, ctx.operationId, ctx.params, { artifactIds, added }),
                ),
            };
          }),

        // The caller's holder stays exactly when the index was written. When no one can tell, the
        // undo throws, and the next run or recovery asks the registry again.
        undo: async (ctx) => {
          const operation = await readOperation(deps.db, ctx.operationId);

          invariant(operation !== null, `operation ${ctx.operationId} exists`);

          const hold = operation.steps.find((step) => step.name === 'hold');

          // the holds commit with the step's end, so a hold that did not end wrote no row
          const added =
            hold?.state === 'succeeded' ? HoldUndoSchema.parse(ctx.undoRecord).added : [];

          if (added.length === 0) {
            await removeOperationHolder(deps.db, ctx.operationId);

            return;
          }

          const isWritten = await probeIndexWritten(operation, ctx.params);

          await withImpTransaction(deps.db, async (trx) => {
            if (!isWritten) {
              await trx
                .deleteFrom('artifact_holders')
                .where('artifact_id', 'in', added)
                .where('holder', '=', ctx.params.holder)
                .execute();
            }

            await removeOperationHolder(trx, ctx.operationId);
          });
        },
      },

      seal: {
        onRestart: 'rerun',
        run: (ctx) =>
          guard(ctx.params.requestId, async () => {
            const closure = await readClosure(ctx.params.artifactIds);

            await deps.artifacts().waitForSeals(
              closure.map((artifact) => artifact.id),
              ctx.signal,
            );

            return {};
          }),
      },

      upload: {
        onRestart: 'rerun',
        run: (ctx) =>
          guard(ctx.params.requestId, async () => {
            const repository = deps.resolveRepository(ctx.params.repositoryKind);

            const closure = await readClosure(ctx.params.artifactIds);

            const digests = new Map(closure.map((artifact) => [artifact.id, artifact.digest]));

            const entries = [];

            for (const artifact of closure) {
              const parentDigest =
                artifact.parentId === null ? null : (digests.get(artifact.parentId) ?? null);

              const entry = await uploadArtifact(repository, artifact, parentDigest, ctx.signal);

              entries.push(entry);
            }

            return { result: { entries } };
          }),
      },

      // The index goes last: its presence is the commit.
      index: {
        onRestart: 'rerun',
        run: (ctx) =>
          guard(ctx.params.requestId, async () => {
            const repository = deps.resolveRepository(ctx.params.repositoryKind);

            const operation = await readOperation(deps.db, ctx.operationId);

            const uploaded = UploadResultSchema.parse(operation?.result);
            const entries = uploaded.entries;
            const index = buildArtifactIndex(entries, ctx.params.annotations);
            const indexDigest = toSha256Digest(buildIndexText(index));

            // from here the index may be in the registry, so the hold's undo asks it
            await ctx.writeUndo({ digest: indexDigest });

            try {
              await repository.putIndex(ctx.params.name, index, ctx.signal);
            } catch (error) {
              // A registry can store the index and then lose its answer, so look before failing.
              // When the look fails too, the step fails, and the hold's undo looks again.
              const stored = await repository
                .readIndex(ctx.params.name, ctx.signal)
                .catch(() => null);

              if (
                stored === null ||
                stored === undefined ||
                toSha256Digest(buildIndexText(stored)) !== indexDigest
              ) {
                throw error;
              }
            }

            const descriptor = {
              name: ctx.params.name,
              digest: indexDigest,
              artifacts: entries.map((entry) => ({ id: entry.id, digest: entry.digest })),
            };

            logger.info('published set {name} with {count} artifact(s)', {
              name: ctx.params.name,
              count: entries.length,
            });

            return { result: descriptor };
          }),
      },

      release: {
        onRestart: 'rerun',
        run: async (ctx) => {
          await removeOperationHolder(deps.db, ctx.operationId);

          return {};
        },
      },
    },
  });
}

// the IDs of the artifacts that lack the holder
async function readMissingHolder(
  db: ImpQueries,
  artifactIds: readonly string[],
  holder: string,
): Promise<string[]> {
  const rows = await db
    .selectFrom('artifact_holders')
    .select('artifact_id')
    .where('artifact_id', 'in', artifactIds)
    .where('holder', '=', holder)
    .execute();

  return artifactIds.filter((id) => !rows.some((row) => row.artifact_id === id));
}
