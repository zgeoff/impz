import { defineOperation, readOperation, toCanonicalJson } from '@impz/durable';
import type { OperationDefinition } from '@impz/durable';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import * as z from 'zod';
import { addStreamDigest } from '../../../core/files/artifacts/add-stream-digest';
import { buildArtifactManifest } from '../../../core/files/artifacts/build-artifact-manifest';
import type { ArtifactManifest } from '../../../core/files/artifacts/build-artifact-manifest';
import { buildOperationHolder } from '../../../core/files/artifacts/build-operation-holder';
import { buildPartDigests } from '../../../core/files/artifacts/build-part-digests';
import { isArtifactHolder } from '../../../core/files/artifacts/is-artifact-holder';
import { parsePartDigests } from '../../../core/files/artifacts/parse-part-digests';
import { removeOperationHolder } from '../../../core/files/artifacts/remove-operation-holder';
import { requireFileParts } from '../../../core/files/artifacts/require-file-parts';
import type { RunPartHashes } from '../../../core/files/artifacts/run-part-hashes';
import { toArtifact } from '../../../core/files/artifacts/to-artifact';
import { toPartMediaType } from '../../../core/files/artifacts/to-part-media-type';
import type { Artifact, ArtifactService, PartHash } from '../../../core/files/artifacts/types';
import { writeHolder } from '../../../core/files/artifacts/write-holder';
import type { ImpDatabase } from '../../../platform/db/open-database';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { toCheckedStream } from '../../../platform/process/to-checked-stream';
import type { StorageBackend } from '../../../vm/storage/storage-backend';
import { ArtifactSetError } from './artifact-set-error';
import { buildArtifactIndex } from './build-artifact-index';
import { buildIndexText } from './build-index-text';
import { buildServedBlobs } from './build-served-blobs';
import { collectParentsFirst } from './collect-parents-first';
import {
  ANNOTATION_ARTIFACT_ID,
  ANNOTATION_ARTIFACT_KIND,
  ANNOTATION_ARTIFACT_TAGS,
  ARTIFACT_PUBLISH_KIND,
} from './constants';
import { putBlobIfMissing } from './put-blob-if-missing';
import { toSha256Digest } from './to-sha256-digest';
import { toStreamForm } from './to-stream-form';
import { toTextStream } from './to-text-stream';
import type { ArtifactRepository, ArtifactRepositoryKind } from './types';
import { UploadResultSchema } from './upload-result-schema';

const PublishParamsSchema = z.object({
  requestId: z.string(),
  name: z.string(),
  repositoryKind: z.enum(['peer', 'registry']),
  artifactIds: z.array(z.string()),
  holder: z.string().refine(isArtifactHolder),
  annotations: z.record(z.string(), z.string()),

  // the move-disk artifacts that the set carries as their `zfs-stream` part in place of their disk
  streamIds: z.array(z.string()).default([]),
});

export type PublishParams = z.infer<typeof PublishParamsSchema>;

interface PublishOperationDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'openPart' | 'streams'>;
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

  // The seal stored each part's hash, and a sealed part never changes, so a publish rereads it
  // from the row. Hashing a disk again reads its whole logical length, holes included.
  const readSealedHashes = async (
    artifact: Artifact,
    hashParts: () => Promise<PartHash[]>,
  ): Promise<PartHash[]> => {
    const row = await deps.db
      .selectFrom('artifacts')
      .select('part_digests')
      .where('id', '=', artifact.id)
      .executeTakeFirst();

    const stored = parsePartDigests(row?.part_digests ?? null, artifact.parts);

    if (stored === null) {
      return hashParts();
    }

    return artifact.parts.map((part) => {
      const entry = stored.parts[part];

      invariant(entry !== undefined, `the stored hash of part ${part} is missing`);

      return { sha256: entry.digest.replace(/^sha256:/u, ''), sizeBytes: entry.sizeBytes };
    });
  };

  // The stream form of a move-disk: its documents, then the stream, then its manifest. Each upload
  // of the stream runs `zfs send` of the pinned snapshot again.
  const uploadStreamForm = async (
    repository: ArtifactRepository,
    artifact: Artifact,
    signal: AbortSignal,
  ) => {
    const row = await deps.db
      .selectFrom('artifacts')
      .selectAll()
      .where('id', '=', artifact.id)
      .executeTakeFirst();

    const form = row === undefined ? null : toStreamForm(row);
    const blobs = form === null ? null : buildServedBlobs(form, null);
    const streams = deps.storage.streams;

    if (form === null || form.digest === null || blobs === null || streams === undefined) {
      throw new ArtifactSetError(
        'ARTIFACT_CHANGED',
        `artifact ${artifact.id} records no zfs-stream on this host`,
      );
    }

    const [manifest, ...rest] = blobs;

    invariant(manifest !== undefined, 'a served form has its manifest first');

    for (const blob of [...rest, manifest]) {
      const origin = blob.origin;

      const open = () =>
        match(origin)
          .with({ kind: 'text' }, (text) => toTextStream(text.text))
          .with({ kind: 'stream' }, (stream) =>
            toCheckedStream(() => streams.openSend(stream.storageKey)),
          )
          .with({ kind: 'part' }, (part) => {
            throw new Error(`the stream form of ${artifact.id} names the file part ${part.part}`);
          })
          .exhaustive();

      await putBlobIfMissing(repository, blob, open, signal);
    }

    return { digest: form.digest, size: manifest.sizeBytes };
  };

  const uploadArtifact = async (
    repository: ArtifactRepository,
    entry: Readonly<{ artifact: Artifact; parentDigest: string | null; isStream: boolean }>,
    signal: AbortSignal,
  ) => {
    const artifact = entry.artifact;
    const parentDigest = entry.parentDigest;

    invariant(artifact.digest !== null, `artifact ${artifact.id} is sealed`);

    const paths = await Promise.all(
      requireFileParts(artifact.id, artifact.parts).map((part) =>
        deps.storage.openPart(artifact.storageKey, part),
      ),
    );

    const hashes = await readSealedHashes(artifact, () => deps.hashParts(paths, signal));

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

    const stored = await deps.db
      .selectFrom('artifacts')
      .select('part_digests')
      .where('id', '=', artifact.id)
      .executeTakeFirst();

    const digests = buildPartDigests(artifact.parts, hashes, built.configDigest);
    const stream = parsePartDigests(stored?.part_digests ?? null, [])?.parts['zfs-stream'];

    // A read of this artifact by a peer finds its parts by these, and never hashes a file. A
    // stream that the capture recorded stays beside them.
    await deps.db
      .updateTable('artifacts')
      .set({ part_digests: stream === undefined ? digests : addStreamDigest(digests, stream) })
      .where('id', '=', artifact.id)
      .where('state', '=', 'ready')
      .execute();

    const uploaded = entry.isStream
      ? await uploadStreamForm(repository, artifact, signal)
      : await uploadFiles(repository, { artifact, built, hashes, paths }, signal);

    const tags = await readTags(artifact.id);

    return {
      id: artifact.id,
      digest: uploaded.digest,
      size: uploaded.size,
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
      // Every artifact that the set names, parents included, gets the operation's holder and the
      // caller's, before any byte leaves the host, so until the caller drops its holder, an index
      // never exists without it. The publish never drops the caller's holder: the caller owns its release.
      hold: {
        onRestart: 'rerun',
        run: (ctx) =>
          guard(ctx.params.requestId, async () => {
            const closure = await readClosure(ctx.params.artifactIds);

            const artifactIds = closure.map((artifact) => artifact.id);

            return {
              write: (trx) =>
                guard(ctx.params.requestId, () =>
                  writeHolds(trx, ctx.operationId, ctx.params.holder, artifactIds),
                ),
            };
          }),

        undo: async (ctx) => {
          await removeOperationHolder(deps.db, ctx.operationId);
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

              const entry = await uploadArtifact(
                repository,
                { artifact, parentDigest, isStream: ctx.params.streamIds.includes(artifact.id) },
                ctx.signal,
              );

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

            try {
              await repository.putIndex(ctx.params.name, index, ctx.signal, ctx.params.holder);
            } catch (error) {
              // a registry can store the index and then lose its answer, so look before failing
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

// the documents of an artifact as sealed, then each part's file, then its manifest
async function uploadFiles(
  repository: ArtifactRepository,
  sealed: Readonly<{
    artifact: Artifact;
    built: ArtifactManifest;
    hashes: readonly PartHash[];
    paths: readonly string[];
  }>,
  signal: AbortSignal,
): Promise<{ digest: string; size: number }> {
  const built = sealed.built;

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

  for (const [index, part] of sealed.artifact.parts.entries()) {
    const hash = sealed.hashes[index];
    const path = sealed.paths[index];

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

  return { digest: built.digest, size };
}

// both holders on every artifact of the closure, in the hold step's commit
async function writeHolds(
  trx: ImpTransaction,
  operationId: string,
  callerHolder: string,
  artifactIds: readonly string[],
): Promise<void> {
  for (const artifactId of artifactIds) {
    for (const holder of [buildOperationHolder(operationId), callerHolder]) {
      const held = await writeHolder(trx, artifactId, holder);

      if (held.kind === 'refused') {
        throw new ArtifactSetError(
          'HOLD_REFUSED',
          `artifact ${artifactId} cannot be published: ${held.refusal.code}`,
        );
      }
    }
  }
}
