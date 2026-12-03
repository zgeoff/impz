import { join } from 'node:path';
import { defineOperation, readOperation } from '@impz/durable';
import type { OperationDefinition } from '@impz/durable';
import * as z from 'zod';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildOperationHolder } from '../../vm/storage/artifacts/build-operation-holder';
import { parseStoredTag } from '../../vm/storage/artifacts/parse-stored-tag';
import { readArtifact } from '../../vm/storage/artifacts/read-artifact';
import { removeOperationHolder } from '../../vm/storage/artifacts/remove-operation-holder';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import { writeHolder } from '../../vm/storage/artifacts/write-holder';
import { writeTag } from '../../vm/storage/artifacts/write-tag';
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
import { OciIndexSchema } from './oci-index-schema';
import { readDocumentBlob } from './read-document-blob';
import { TagsAnnotationSchema } from './tags-annotation-schema';
import { toPartFileName } from './to-part-file-name';
import { toPartMediaType } from './to-part-media-type';
import type { ArtifactRepository } from './types';
import { writeBlobFile } from './write-blob-file';

const FetchParamsSchema = z.object({
  requestId: z.string(),
  name: z.string(),
  repositoryKind: z.enum(['peer', 'registry']),
  holder: z.string(),
  tags: z.enum(['keep', 'drop']),
});

export type FetchParams = z.infer<typeof FetchParamsSchema>;

const StageUndoSchema = z.object({ ids: z.array(z.string()) });

type StagedStep = FetchPlan['artifacts'][number];

interface StagedItem {
  readonly id: string;
  readonly config: { readonly parts: readonly ('disk' | 'config' | 'vmstate' | 'mem')[] };
  readonly layers: readonly {
    readonly mediaType: string;
    readonly digest: string;
    readonly size: number;
  }[];
}

interface FetchOperationDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<
    StorageBackend,
    'writeArtifactTree' | 'renameArtifact' | 'removeArtifact' | 'openPart'
  >;
  readonly artifacts: () => Pick<ArtifactService, 'waitForSeals'>;
  readonly now: () => number;
  readonly resolveRepository: (requestId: string, kind: 'peer' | 'registry') => ArtifactRepository;
  readonly rememberFailure: (requestId: string, error: unknown) => void;
}

export function toFetchStageKey(operationId: string, artifactId: string): string {
  return `fetch-${operationId}-${artifactId}`;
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

  const dropStaged = async (operationId: string, ids: readonly string[]): Promise<void> => {
    for (const id of ids) {
      await deps.storage.removeArtifact(toFetchStageKey(operationId, id));

      // a commit that failed after its rename leaves the files at the key, with no row to name them
      if ((await readArtifact(deps.db, id)) === undefined) {
        await deps.storage.removeArtifact(id);
      }
    }
  };

  const stage = async (
    operationId: string,
    params: FetchParams,
    signal: AbortSignal,
    writeIds: (ids: readonly string[]) => Promise<void>,
  ): Promise<FetchPlan> => {
    const repository = deps.resolveRepository(params.requestId, params.repositoryKind);

    const index = await repository.readIndex(params.name);

    if (index === undefined) {
      throw new ArtifactSetError('SET_MISSING', `no set named ${params.name}`);
    }

    const parsedIndex = OciIndexSchema.safeParse(index);

    if (!parsedIndex.success) {
      throw new ArtifactSetError('SET_INVALID', `set ${params.name} is not a valid index`);
    }

    const described = [];

    for (const entry of parsedIndex.data.manifests) {
      const id = entry.annotations[ANNOTATION_ARTIFACT_ID];
      const tagsText = entry.annotations[ANNOTATION_ARTIFACT_TAGS];

      if (id === undefined || tagsText === undefined) {
        throw new ArtifactSetError('SET_INVALID', `manifest ${entry.digest} names no artifact ID`);
      }

      const manifestText = await readDocumentBlob(repository, {
        mediaType: entry.mediaType,
        digest: entry.digest,
        sizeBytes: entry.size,
      });

      const manifest = ArtifactManifestSchema.parse(JSON.parse(manifestText));

      const configText = await readDocumentBlob(repository, {
        mediaType: manifest.config.mediaType,
        digest: manifest.config.digest,
        sizeBytes: manifest.config.size,
      });

      const config = ArtifactConfigSchema.parse(JSON.parse(configText));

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
        config,
        layers: manifest.layers,
        tags: TagsAnnotationSchema.parse(JSON.parse(tagsText)),
      });
    }

    if (new Set(described.map((item) => item.id)).size !== described.length) {
      throw new ArtifactSetError('SET_INVALID', `set ${params.name} names an artifact twice`);
    }

    await writeIds(described.map((item) => item.id));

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

    const planned: StagedStep[] = [];

    for (const item of described) {
      const isNew = !existing.has(item.id);

      if (isNew) {
        await stageArtifact(operationId, item, signal, repository);
      }

      planned.push({
        id: item.id,
        kind: item.config.kind,
        digest: item.digest,
        parts: item.config.parts,
        meta: item.config.meta,
        parentId: parentIds.get(item.id) ?? null,
        sizeBytes: item.layers.reduce((sum, layer) => sum + layer.size, 0),
        tags: item.tags,
        isNew,
      });
    }

    return { artifacts: collectParentsFirst(planned) };
  };

  const stageArtifact = async (
    operationId: string,
    item: Readonly<StagedItem>,
    signal: AbortSignal,
    repository: ArtifactRepository,
  ): Promise<void> => {
    const files = item.config.parts.map((part) => toPartFileName(part));

    await deps.storage.writeArtifactTree(
      toFetchStageKey(operationId, item.id),
      async (directory) => {
        for (const [at, file] of files.entries()) {
          const layer = item.layers[at];

          if (layer === undefined) {
            throw new ArtifactSetError('SET_INVALID', `artifact ${item.id} lacks a layer`);
          }

          const blob = { mediaType: layer.mediaType, digest: layer.digest, sizeBytes: layer.size };

          const body = await repository.openBlob(blob);

          await writeBlobFile(join(directory, file), blob, body, signal);
        }
      },
    );
  };

  const commitRows = async (
    trx: ImpTransaction,
    operationId: string,
    params: FetchParams,
    plan: FetchPlan,
  ): Promise<void> => {
    const at = deps.now();

    const hold = async (artifactId: string, holder: string): Promise<void> => {
      const held = await writeHolder(trx, artifactId, holder);

      if (held.kind === 'refused') {
        throw new ArtifactSetError('HOLD_REFUSED', `artifact ${artifactId}: ${held.refusal.code}`);
      }
    };

    for (const artifact of plan.artifacts) {
      if (artifact.isNew) {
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
            meta: artifact.meta === null ? null : JSON.stringify(artifact.meta),
            size_bytes: artifact.sizeBytes,
            created_at: at,
            last_used_at: at,
          })
          .execute();

        if (artifact.parentId !== null) {
          await hold(artifact.parentId, `artifact:${artifact.id}`);
        }
      }

      await hold(artifact.id, buildOperationHolder(operationId));
      await hold(artifact.id, params.holder);

      if (params.tags === 'keep') {
        for (const stored of artifact.tags) {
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
      }
    }
  };

  return defineOperation<FetchParams, ImpTransaction>({
    kind: ARTIFACT_FETCH_KIND,
    parseParams: (value) => FetchParamsSchema.parse(value),
    steps: {
      // Writes nothing but staging and holders, so a cut leaves no row. The undo record comes first:
      // every cut after it runs the undo.
      stage: {
        onRestart: 'rerun',
        run: (ctx) =>
          guard(ctx.params.requestId, async () => {
            // a rerun after a restart keeps the IDs that the cut run named, so its undo finds
            // their staging
            const previous = StageUndoSchema.safeParse(ctx.undoRecord);
            const named = previous.success ? previous.data.ids : [];

            await ctx.writeUndo({ ids: named });

            const plan = await stage(ctx.operationId, ctx.params, ctx.signal, (ids) =>
              ctx.writeUndo({ ids: [...new Set([...named, ...ids])] }),
            );

            return { result: plan };
          }),
        undo: async (ctx) => {
          const record = StageUndoSchema.safeParse(ctx.undoRecord);
          const ids = record.success ? record.data.ids : [];

          await dropStaged(ctx.operationId, ids);
          await removeOperationHolder(deps.db, ctx.operationId);
        },
      },

      // The rows, tags and holders of every artifact commit in one transaction, with the end of the
      // step, so a commit that a restart finds running has no row, and its renames find the files
      // already moved.
      commit: {
        onRestart: 'unknown',
        resolve: () => Promise.resolve('rerun'),
        run: (ctx) =>
          guard(ctx.params.requestId, async () => {
            const operation = await readOperation(deps.db, ctx.operationId);

            const plan = FetchPlanSchema.parse(operation?.result);

            for (const artifact of plan.artifacts) {
              if (artifact.isNew) {
                await deps.storage.renameArtifact(
                  toFetchStageKey(ctx.operationId, artifact.id),
                  artifact.id,
                );
              }
            }

            return {
              result: { ids: plan.artifacts.map((artifact) => artifact.id) },
              write: (trx) => commitRows(trx, ctx.operationId, ctx.params, plan),
            };
          }),
      },

      release: {
        onRestart: 'rerun',
        run: async (ctx) => {
          await removeOperationHolder(deps.db, ctx.operationId);

          logger.info('fetched set {name}', { name: ctx.params.name });

          return {};
        },
      },
    },
  });
}
