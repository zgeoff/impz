import { defineOperation, readOperation } from '@impz/durable';
import type { OperationDefinition } from '@impz/durable';
import { isRecord } from '@zgeoff/std';
import * as z from 'zod';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildOperationHolder } from '../../vm/storage/artifacts/build-operation-holder';
import { buildPartDigests } from '../../vm/storage/artifacts/build-part-digests';
import { parseStoredTag } from '../../vm/storage/artifacts/parse-stored-tag';
import { removeOperationHolder } from '../../vm/storage/artifacts/remove-operation-holder';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import { writeHolder } from '../../vm/storage/artifacts/write-holder';
import { writeTag } from '../../vm/storage/artifacts/write-tag';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { ArtifactConfigSchema } from './artifact-config-schema';
import { ArtifactManifestSchema } from './artifact-manifest-schema';
import { ArtifactSetError } from './artifact-set-error';
import { collectParentsFirst } from './collect-parents-first';
import {
  ANNOTATION_ARTIFACT_ID,
  ANNOTATION_ARTIFACT_KIND,
  ANNOTATION_ARTIFACT_TAGS,
  ARTIFACT_FETCH_KIND,
} from './constants';
import { FetchPlanSchema } from './fetch-plan-schema';
import type { FetchPlan } from './fetch-plan-schema';
import { isFetchableArtifactID } from './is-fetchable-artifact-id';
import { makeRoomCounter } from './make-room-counter';
import { OciIndexSchema } from './oci-index-schema';
import { readDocumentBlob } from './read-document-blob';
import { receiveFetchStream } from './receive-fetch-stream';
import { requireTakenParts } from './require-taken-parts';
import { MAX_BOUNDED_MANIFESTS, requireWithinBounds } from './require-within-bounds';
import { TagsAnnotationSchema } from './tags-annotation-schema';
import { toFetchStagePrefix } from './to-fetch-stage-prefix';
import { toPartMediaType } from './to-part-media-type';
import type { ArtifactRepository, FetchRepository } from './types';
import { writeStagedArtifact } from './write-staged-artifact';

const FetchRepositorySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('registry') }),
  z.object({
    kind: z.literal('peer'),
    url: z.string(),
    issuer: z.string(),

    // the ID of the ticket whose secret every read of the peer presents, read afresh at each dial
    ticketId: z.string(),
  }),
]);

const FetchParamsFieldsSchema = z.object({
  requestId: z.string(),
  name: z.string(),
  repository: FetchRepositorySchema,
  holder: z.string(),
  tags: z.enum(['keep', 'drop']),

  // the byte limit of the set, kept with the params so a restart enforces the same one
  maxBytes: z.int().nonnegative().nullable().default(null),

  // the most room the staging holds, kept with the params as the limit is; null holds what the
  // fresh layers declare
  roomBytes: z.int().nonnegative().nullable().default(null),

  // The move-disk as a `zfs send` stream, received under this quota, whose disk image has this
  // length. Null takes no stream, and refuses a set that carries one.
  stream: z
    .object({ quotaBytes: z.int().positive(), diskBytes: z.int().positive() })
    .nullable()
    .default(null),
});

// Params that an older impd stored name the registry as `repositoryKind`, and no peer was ever
// stored that way.
const FetchParamsSchema = z.preprocess((value) => {
  if (isRecord(value) && 'repositoryKind' in value && !('repository' in value)) {
    const { repositoryKind, ...rest } = value;

    return { ...rest, repository: { kind: repositoryKind } };
  }

  return value;
}, FetchParamsFieldsSchema);

export type FetchParams = z.infer<typeof FetchParamsFieldsSchema>;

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
}

export function createFetchOperation(
  deps: Readonly<FetchOperationDeps>,
): OperationDefinition<FetchParams, ImpTransaction> {
  const logger = getImpdLogger('artifact');

  const guard = async <T>(requestId: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      deps.rememberFailure(requestId, error);
      throw error;
    }
  };

  // Only the staging goes. The files at an artifact's own key are never this operation's to
  // remove here: the commit removes the ones it moved when it fails, and no other path owns them.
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

    const described = [];

    if (params.maxBytes !== null && parsedIndex.data.manifests.length > MAX_BOUNDED_MANIFESTS) {
      throw new ArtifactSetError(
        'SET_INVALID',
        `set ${params.name} names ${String(parsedIndex.data.manifests.length)} manifests, over the ${String(MAX_BOUNDED_MANIFESTS)} that a bounded fetch takes`,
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

  // The caller holds the database's one writer, so a row that is absent here stays absent until
  // this transaction ends. That makes the files at its key this fetch's own to move in, and to
  // remove again when the commit fails.
  const commitRows = async (
    trx: ImpTransaction,
    operationId: string,
    params: FetchParams,
    plan: FetchPlan,
  ): Promise<void> => {
    const at = deps.now();
    const moved: string[] = [];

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

    const streams = deps.storage.streams;

    try {
      for (const artifact of plan.artifacts) {
        const isInserted = artifact.isNew ? await insertRow(artifact) : false;

        if (isInserted) {
          // The row comes first, so a fetch that lost the race never touches the winner's files.
          // A host with no streams staged none, so its rename finds nothing to move and fails.
          await (artifact.parts.includes('zfs-stream') && streams !== undefined
            ? streams.commit(toFetchStagePrefix(operationId), artifact.id)
            : deps.storage.renameArtifact(toFetchStageKey(operationId, artifact.id), artifact.id));

          moved.push(artifact.id);

          if (artifact.parentId !== null) {
            await hold(artifact.parentId, `artifact:${artifact.id}`);
          }
        }

        // an artifact sealed before part digests existed has none, and the manifest that matched its
        // digest holds the ones its files have
        if (!isInserted && artifact.partDigests !== null) {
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
    } catch (error) {
      // the transaction rolls back, so no row names the files that this call moved in
      for (const id of moved) {
        await deps.storage.removeArtifact(id);
      }

      throw error;
    }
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

      // The rows, tags and holders of every artifact commit in one transaction, with the end of the
      // step, and the files move to their keys inside it, so a commit that a restart finds running
      // has no row, and its moves find the files already in place.
      commit: {
        onRestart: 'unknown',
        resolve: () => Promise.resolve('rerun'),
        run: (ctx) =>
          guard(ctx.params.requestId, async () => {
            const operation = await readOperation(deps.db, ctx.operationId);

            const plan = FetchPlanSchema.parse(operation?.result);

            return {
              result: {
                ids: plan.artifacts.map((artifact) => artifact.id),
                annotations: plan.annotations,
              },
              write: (trx) => commitRows(trx, ctx.operationId, ctx.params, plan),
            };
          }),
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
