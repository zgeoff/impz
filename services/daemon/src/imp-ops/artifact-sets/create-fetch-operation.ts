import { defineOperation, readOperation } from '@impz/durable';
import type { OperationDefinition } from '@impz/durable';
import {
  ANNOTATION_ARTIFACT_ID,
  ANNOTATION_ARTIFACT_KIND,
  ANNOTATION_ARTIFACT_TAGS,
  ARTIFACT_FETCH_KIND,
} from '../../features/moves/sets/constants';
import { createFetchPublication } from '../../features/moves/sets/create-fetch-publication';
import { OciIndexSchema } from '../../features/moves/sets/oci-index-schema';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildOperationHolder } from '../../vm/storage/artifacts/build-operation-holder';
import { buildPartDigests } from '../../vm/storage/artifacts/build-part-digests';
import { FetchPublicationSchema } from '../../vm/storage/artifacts/fetch-publication-schema';
import { parseStoredTag } from '../../vm/storage/artifacts/parse-stored-tag';
import { removeOperationHolder } from '../../vm/storage/artifacts/remove-operation-holder';
import { toPartMediaType } from '../../vm/storage/artifacts/to-part-media-type';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import { writeHolder } from '../../vm/storage/artifacts/write-holder';
import { writeTag } from '../../vm/storage/artifacts/write-tag';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { ArtifactConfigSchema } from './artifact-config-schema';
import { ArtifactManifestSchema } from './artifact-manifest-schema';
import { ArtifactSetError } from './artifact-set-error';
import { collectParentsFirst } from './collect-parents-first';
import { FetchParamsSchema } from './fetch-params-schema';
import type { FetchParams } from './fetch-params-schema';
import { FetchPlanSchema } from './fetch-plan-schema';
import type { FetchPlan } from './fetch-plan-schema';
import { isFetchableArtifactID } from './is-fetchable-artifact-id';
import { makeRoomCounter } from './make-room-counter';
import { readDocumentBlob } from './read-document-blob';
import { receiveFetchStream } from './receive-fetch-stream';
import { requireHistoryWithin } from './require-history-within';
import { requireTakenParts } from './require-taken-parts';
import { MAX_BOUNDED_MANIFESTS, requireWithinBounds } from './require-within-bounds';
import { TagsAnnotationSchema } from './tags-annotation-schema';
import { toFetchStagePrefix } from './to-fetch-stage-prefix';
import { toIndexDigest } from './to-index-digest';
import type { ArtifactRepository, FetchRepository } from './types';
import { writeStagedArtifact } from './write-staged-artifact';

type StagedStep = FetchPlan['artifacts'][number];

interface FetchOperationDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<
    StorageBackend,
    | 'writeArtifactTree'
    | 'renameArtifact'
    | 'removeArtifact'
    | 'openPart'
    | 'readArtifactKeys'
    | 'streams'
  >;
  readonly artifacts: () => Pick<ArtifactService, 'waitForSeals'>;
  readonly now: () => number;

  // the staged files are held to this room before the first is written
  readonly diskBudget: Pick<DiskBudget, 'withRoom'>;

  // true while the caller of this request holds its room, so the staging holds none of its own
  readonly isRoomHeld: (requestId: string) => boolean;
  readonly resolveRepository: (target: FetchRepository) => ArtifactRepository;
  readonly rememberFailure: (requestId: string, error: unknown) => void;

  // the most artifacts that a bounded fetch takes, in place of the 64 of production
  readonly maxBoundedManifests?: number;
}

export function createFetchOperation(
  deps: Readonly<FetchOperationDeps>,
): OperationDefinition<FetchParams, ImpTransaction> {
  const logger = getImpdLogger('artifact');

  const publication = createFetchPublication({
    ...deps,
    toStagePrefix: toFetchStagePrefix,
    isFetchableID: isFetchableArtifactID,
  });

  const maxManifests = deps.maxBoundedManifests ?? MAX_BOUNDED_MANIFESTS;

  const guard = async <T>(requestId: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      deps.rememberFailure(requestId, error);
      throw error;
    }
  };

  // The commit's undo handles published keys before the stage's undo removes staging.
  const removeStaging = async (operationId: string): Promise<void> => {
    const keys = await deps.storage.readArtifactKeys(toFetchStagePrefix(operationId));

    for (const key of keys) {
      await deps.storage.removeArtifact(key);
    }
  };

  const stage = async (
    operationId: string,
    params: FetchParams,
    signal: AbortSignal,
  ): Promise<FetchPlan> => {
    const repository = deps.resolveRepository(params.repository);

    const index = await repository.readIndex(params.name, signal);

    if (index === undefined) {
      throw new ArtifactSetError('SET_MISSING', `no set named ${params.name}`);
    }

    const parsedIndex = OciIndexSchema.safeParse(index);

    if (!parsedIndex.success) {
      throw new ArtifactSetError('SET_INVALID', `set ${params.name} is not a valid index`);
    }

    if (params.indexDigest !== null && toIndexDigest(index) !== params.indexDigest) {
      throw new ArtifactSetError(
        'SET_INVALID',
        `set ${params.name} is not the index that its caller checked`,
      );
    }

    const described = [];

    if (params.maxBytes !== null && parsedIndex.data.manifests.length > maxManifests) {
      throw new ArtifactSetError(
        'SET_INVALID',
        `set ${params.name} names ${String(parsedIndex.data.manifests.length)} manifests, over the ${String(maxManifests)} that a bounded fetch takes`,
      );
    }

    for (const entry of parsedIndex.data.manifests) {
      const id = entry.annotations[ANNOTATION_ARTIFACT_ID];
      const tagsText = entry.annotations[ANNOTATION_ARTIFACT_TAGS];

      if (id === undefined || tagsText === undefined) {
        throw new ArtifactSetError('SET_INVALID', `manifest ${entry.digest} names no artifact ID`);
      }

      if (!isFetchableArtifactID(id)) {
        throw new ArtifactSetError('SET_INVALID', `${JSON.stringify(id)} cannot name an artifact`);
      }

      const manifestText = await readDocumentBlob(
        repository,
        { mediaType: entry.mediaType, digest: entry.digest, sizeBytes: entry.size },
        signal,
      );

      const manifest = ArtifactManifestSchema.parse(JSON.parse(manifestText));

      const configText = await readDocumentBlob(
        repository,
        {
          mediaType: manifest.config.mediaType,
          digest: manifest.config.digest,
          sizeBytes: manifest.config.size,
        },
        signal,
      );

      const config = ArtifactConfigSchema.parse(JSON.parse(configText));

      requireTakenParts(id, config.kind, config.parts, params.stream !== null);

      const matchesLayers =
        manifest.layers.length === config.parts.length &&
        manifest.layers.every((layer, at) => {
          const part = config.parts[at];

          return part !== undefined && layer.mediaType === toPartMediaType(part);
        });

      if (
        !matchesLayers ||
        manifest.artifactType !== `application/vnd.impz.${config.kind}.v1` ||
        entry.artifactType !== manifest.artifactType ||
        entry.annotations[ANNOTATION_ARTIFACT_KIND] !== config.kind
      ) {
        throw new ArtifactSetError(
          'SET_INVALID',
          `manifest ${entry.digest} disagrees with its set`,
        );
      }

      described.push({
        id,
        digest: entry.digest,
        configDigest: manifest.config.digest,
        config,
        layers: manifest.layers,
        tags: TagsAnnotationSchema.parse(JSON.parse(tagsText)),
      });
    }

    requireWithinBounds(params.name, params.maxBytes, described);
    requireHistoryWithin(params.name, params.history, described);

    // the staging dataset is the operation's own, so it holds one stream
    if (described.filter((item) => item.config.parts.includes('zfs-stream')).length > 1) {
      throw new ArtifactSetError('SET_INVALID', `set ${params.name} carries more than one stream`);
    }

    if (new Set(described.map((item) => item.id)).size !== described.length) {
      throw new ArtifactSetError('SET_INVALID', `set ${params.name} names an artifact twice`);
    }

    const inSet = new Map(described.map((item) => [item.digest, item.id]));

    // the parents that are stored here, or the IDs of the set that are
    const parentIds = new Map<string, string>();
    const keptIds = new Set<string>();

    for (const item of described) {
      const parentDigest = item.config.parentDigest;

      if (parentDigest === null) {
        continue;
      }

      const parentInSet = inSet.get(parentDigest);

      if (parentInSet !== undefined) {
        parentIds.set(item.id, parentInSet);
        continue;
      }

      const local = await deps.db
        .selectFrom('artifacts')
        .select('id')
        .where('digest', '=', parentDigest)
        .where('state', '=', 'ready')
        .executeTakeFirst();

      if (local === undefined) {
        throw new ArtifactSetError(
          'PARENT_MISSING',
          `artifact ${item.id} names parent ${parentDigest}, which the set and this host lack`,
        );
      }

      parentIds.set(item.id, local.id);
      keptIds.add(local.id);
    }

    const describedIds = described.map((item) => item.id);

    const existingRows = await deps.db
      .selectFrom('artifacts')
      .select('id')
      .where('id', 'in', describedIds)
      .execute();

    const existing = new Set(existingRows.map((row) => row.id));

    // every artifact that the fetch reads here stays until the operation ends
    await withImpTransaction(deps.db, async (trx) => {
      for (const id of [...existing, ...keptIds]) {
        const held = await writeHolder(trx, id, buildOperationHolder(operationId));

        if (held.kind === 'refused') {
          throw new ArtifactSetError('HOLD_REFUSED', `artifact ${id} is ${held.refusal.code}`);
        }
      }
    });

    if (existing.size > 0) {
      const sealed = await deps.artifacts().waitForSeals([...existing], signal);

      for (const artifact of sealed) {
        const wanted = described.find((item) => item.id === artifact.id);

        if (wanted?.digest !== artifact.digest) {
          throw new ArtifactSetError(
            'ID_DIGEST_MISMATCH',
            `artifact ${artifact.id} exists here with digest ${artifact.digest ?? 'none'}, not ${wanted?.digest ?? 'none'}`,
          );
        }
      }
    }

    const fresh = described.filter((item) => !existing.has(item.id));
    const freshFiles = fresh.filter((item) => !item.config.parts.includes('zfs-stream'));
    const freshStream = fresh.find((item) => item.config.parts.includes('zfs-stream'));

    const freshBytes = freshFiles.reduce(
      (sum, item) => sum + item.layers.reduce((layerSum, layer) => layerSum + layer.size, 0),
      0,
    );

    const allocated = new Map<string, number>();

    // refuses before the first byte lands when the files, or a stream's quota, would eat into the reserve
    const roomBytes =
      Math.min(params.roomBytes ?? freshBytes, freshBytes) +
      (freshStream === undefined ? 0 : (params.stream?.quotaBytes ?? 0));

    // a room the caller names is less than the layers declare, so their data must stay within it
    const staging = {
      signal,
      repository,
      countWrite: makeRoomCounter(params.name, params.roomBytes),
    };

    const stageFresh = async (): Promise<void> => {
      for (const item of freshFiles) {
        const key = toFetchStageKey(operationId, item.id);

        const stagedBytes = await writeStagedArtifact(deps.storage, key, item, staging);

        allocated.set(item.id, stagedBytes);
      }

      if (freshStream !== undefined) {
        await receiveFetchStream(
          deps.storage.streams,
          {
            operationId,
            artifactId: freshStream.id,
            layer: freshStream.layers[0],
            bounds: params.stream,
          },
          staging,
        );
      }
    };

    // a caller that holds the room has checked it, and its hold covers these writes
    await (deps.isRoomHeld(params.requestId)
      ? stageFresh()
      : deps.diskBudget.withRoom(roomBytes, stageFresh));

    const planned: StagedStep[] = described.map((item) => ({
      id: item.id,
      kind: item.config.kind,
      digest: item.digest,
      parts: item.config.parts,
      meta: item.config.meta,
      parentId: parentIds.get(item.id) ?? null,

      // what the staged files take on disk: a hole in a sparse file costs nothing
      sizeBytes: allocated.get(item.id) ?? item.layers.reduce((sum, layer) => sum + layer.size, 0),
      partDigests: buildPartDigests(
        item.config.parts,
        item.layers.map((layer) => ({
          sizeBytes: layer.size,
          sha256: layer.digest.slice('sha256:'.length),
        })),
        item.configDigest,
      ),
      tags: item.tags,
      isNew: !existing.has(item.id),
    }));

    return { artifacts: collectParentsFirst(planned), annotations: parsedIndex.data.annotations };
  };

  const commitRows = async (
    trx: ImpTransaction,
    operationId: string,
    params: FetchParams,
    plan: FetchPlan,
  ): Promise<StagedStep[]> => {
    const at = deps.now();

    const hold = async (artifactId: string, holder: string): Promise<void> => {
      const held = await writeHolder(trx, artifactId, holder);

      if (held.kind === 'refused') {
        throw new ArtifactSetError('HOLD_REFUSED', `artifact ${artifactId}: ${held.refusal.code}`);
      }
    };

    const insertRow = async (artifact: Readonly<StagedStep>): Promise<boolean> => {
      const row = await trx
        .selectFrom('artifacts')
        .select(['digest', 'state'])
        .where('id', '=', artifact.id)
        .executeTakeFirst();

      // another fetch of this ID committed first, and its files are the ones at the key
      if (row !== undefined) {
        if (row.digest !== artifact.digest || row.state !== 'ready') {
          throw new ArtifactSetError(
            'ID_DIGEST_MISMATCH',
            `artifact ${artifact.id} now exists here with digest ${row.digest ?? 'none'}, not ${artifact.digest}`,
          );
        }

        return false;
      }

      await trx
        .insertInto('artifacts')
        .values({
          id: artifact.id,
          kind: artifact.kind,
          origin_imp_id: null,
          parent_id: artifact.parentId,
          storage_key: artifact.id,
          digest: artifact.digest,
          seal_error: null,
          source_digest: null,
          seal_deferred: 0,
          state: 'ready',
          parts: JSON.stringify(artifact.parts),
          part_digests: artifact.partDigests,
          meta: artifact.meta === null ? null : JSON.stringify(artifact.meta),
          size_bytes: artifact.sizeBytes,
          created_at: at,
          last_used_at: at,
        })
        .execute();

      return true;
    };

    const writeTags = async (artifact: Readonly<StagedStep>): Promise<void> => {
      for (const stored of artifact.tags) {
        const named = await trx
          .selectFrom('artifact_tags')
          .select('artifact_id')
          .where('scope', '=', stored.scope)
          .where('name', '=', stored.name)
          .executeTakeFirst();

        // writeTag moves an image or a sleep tag that another artifact holds, and a fetch never
        // takes a name from an artifact that is here
        if (named !== undefined && named.artifact_id !== artifact.id) {
          throw new ArtifactSetError(
            'HOLD_REFUSED',
            `tag ${stored.scope}/${stored.name} of artifact ${artifact.id}: ARTIFACT_TAG_TAKEN by ${named.artifact_id}`,
          );
        }

        const tagged = await writeTag(trx, artifact.id, parseStoredTag(stored), {
          ref: null,
          atMs: at,
        });

        if (tagged.kind === 'refused') {
          throw new ArtifactSetError(
            'HOLD_REFUSED',
            `tag ${stored.scope}/${stored.name} of artifact ${artifact.id}: ${tagged.refusal.code}`,
          );
        }
      }
    };

    const fresh: StagedStep[] = [];

    for (const artifact of plan.artifacts) {
      const isInserted = artifact.isNew ? await insertRow(artifact) : false;

      if (isInserted) {
        fresh.push(artifact);

        if (artifact.parentId !== null) {
          await hold(artifact.parentId, `artifact:${artifact.id}`);
        }
      } else if (artifact.partDigests !== null) {
        // The matching manifest supplies part digests for artifacts sealed before we stored them.
        await trx
          .updateTable('artifacts')
          .set({ part_digests: artifact.partDigests })
          .where('id', '=', artifact.id)
          .where('state', '=', 'ready')
          .where('part_digests', 'is', null)
          .execute();
      }

      await hold(artifact.id, buildOperationHolder(operationId));
      await hold(artifact.id, params.holder);

      if (params.tags === 'keep') {
        await writeTags(artifact);
      }
    }

    return fresh;
  };

  return defineOperation<FetchParams, ImpTransaction>({
    kind: ARTIFACT_FETCH_KIND,
    parseParams: (value) => FetchParamsSchema.parse(value),
    steps: {
      // Writes nothing but staging and holders, so a cut leaves no row. The undo record comes first:
      // every cut after it runs the undo, which finds the staging by the operation's ID alone.
      stage: {
        onRestart: 'rerun',
        run: (ctx) =>
          guard(ctx.params.requestId, async () => {
            await ctx.writeUndo({});

            const plan = await stage(ctx.operationId, ctx.params, ctx.signal);

            return { result: plan };
          }),
        undo: async (ctx) => {
          await removeStaging(ctx.operationId);
          await removeOperationHolder(deps.db, ctx.operationId);
        },
      },

      // Record the stages before renaming. If the transaction rolls back, a rerun can finish
      // those renames while committing the rows, tags and holds with the end of the step.
      commit: {
        onRestart: 'unknown',
        resolve: () => Promise.resolve('rerun'),
        run: (ctx) =>
          guard(ctx.params.requestId, async () => {
            const operation = await readOperation(deps.db, ctx.operationId);

            const plan = FetchPlanSchema.parse(operation?.result);
            const stored = FetchPublicationSchema.safeParse(ctx.undoRecord);

            const files = stored.success
              ? stored.data.fetchPublication
              : await publication.readStagedFiles(ctx.operationId, toPublishedFiles(plan));

            if (!stored.success) {
              await ctx.writeUndo({ fetchPublication: files });
            }

            return {
              result: {
                ids: plan.artifacts.map((artifact) => artifact.id),
                annotations: plan.annotations,
              },
              write: async (trx) => {
                const fresh = await commitRows(trx, ctx.operationId, ctx.params, plan);

                const published = fresh.map((artifact) => toPublishedFile(artifact));

                await publication.publish(ctx.operationId, published, files);
              },
            };
          }),
        undo: async (ctx) => {
          const stored = FetchPublicationSchema.safeParse(ctx.undoRecord);

          // A legacy commit recorded no renames. Leave unnamed final keys for files.sweep.
          if (stored.success) {
            await publication.undo(ctx.operationId, stored.data.fetchPublication);
          }
        },
      },

      // Every artifact that the commit moved has left staging by now: an ID that another fetch
      // committed first keeps its staging until this step removes it.
      release: {
        onRestart: 'rerun',
        run: async (ctx) => {
          await removeStaging(ctx.operationId);
          await removeOperationHolder(deps.db, ctx.operationId);

          logger.info('fetched set {name}', { name: ctx.params.name });

          return {};
        },
      },
    },
  });
}

function toFetchStageKey(operationId: string, artifactId: string): string {
  return `${toFetchStagePrefix(operationId)}${artifactId}`;
}

function toPublishedFiles(plan: FetchPlan) {
  return plan.artifacts
    .filter((artifact) => artifact.isNew)
    .map((artifact) => toPublishedFile(artifact));
}

function toPublishedFile(artifact: StagedStep) {
  return { id: artifact.id, isStream: artifact.parts.includes('zfs-stream') };
}
