import { defineOperation, readOperation, toCanonicalJson } from '@impz/durable';
import type { OperationDefinition } from '@impz/durable';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import type { ImpDatabase } from '../../platform/db/open-database';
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
} from './constants';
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

// the artifacts that the caller's holder was new on when the hold step wrote it
const HoldUndoSchema = z.object({ wrote: z.array(z.string()) });

export type PublishParams = z.infer<typeof PublishParamsSchema>;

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

  return defineOperation<PublishParams, ImpTransaction>({
    kind: ARTIFACT_PUBLISH_KIND,
    parseParams: (value) => PublishParamsSchema.parse(value),
    steps: {
      // every artifact that the set names, parents included, is held until the operation ends
      hold: {
        onRestart: 'rerun',
        run: (ctx) =>
          guard(ctx.params.requestId, async () => {
            const closure = await readClosure(ctx.params.artifactIds);

            const holder = ctx.params.holder;

            // The artifacts that the caller's holder is new on are this operation's to drop again.
            // The record comes before the rows, and a rerun keeps what the first run recorded.
            const had = await deps.db
              .selectFrom('artifact_holders')
              .select('artifact_id')
              .where('holder', '=', holder)
              .where(
                'artifact_id',
                'in',
                closure.map((artifact) => artifact.id),
              )
              .execute();

            const hadIds = new Set(had.map((row) => row.artifact_id));
            const wrote = new Set(HoldUndoSchema.parse(ctx.undoRecord ?? { wrote: [] }).wrote);

            for (const artifact of closure) {
              if (!hadIds.has(artifact.id)) {
                wrote.add(artifact.id);
              }
            }

            await ctx.writeUndo({ wrote: [...wrote] });

            await withImpTransaction(deps.db, async (trx) => {
              for (const artifact of closure) {
                const held = await writeHolder(
                  trx,
                  artifact.id,
                  buildOperationHolder(ctx.operationId),
                );

                if (held.kind === 'refused') {
                  throw new ArtifactSetError(
                    'HOLD_REFUSED',
                    `artifact ${artifact.id} cannot be published: ${held.refusal.code}`,
                  );
                }

                const kept = await writeHolder(trx, artifact.id, holder);

                if (kept.kind === 'refused') {
                  throw new ArtifactSetError(
                    'HOLD_REFUSED',
                    `artifact ${artifact.id} cannot be published: ${kept.refusal.code}`,
                  );
                }
              }
            });

            return {};
          }),
        undo: async (ctx) => {
          await removeOperationHolder(deps.db, ctx.operationId);

          const wrote = HoldUndoSchema.parse(ctx.undoRecord ?? { wrote: [] }).wrote;

          await deps.db
            .deleteFrom('artifact_holders')
            .where('holder', '=', ctx.params.holder)
            .where('artifact_id', 'in', wrote)
            .execute();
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

            await repository.putIndex(ctx.params.name, index, ctx.signal);

            const descriptor = {
              name: ctx.params.name,
              digest: toSha256Digest(buildIndexText(index)),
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
