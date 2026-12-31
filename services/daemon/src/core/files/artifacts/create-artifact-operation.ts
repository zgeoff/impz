import { copyFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { defineOperation, readOperation } from '@impz/durable';
import type { JsonValue, OperationDefinition } from '@impz/durable';
import { match } from 'ts-pattern';
import * as z from 'zod';
import type { ImpDatabase } from '../../../platform/db/open-database';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { withImpTransaction } from '../../../platform/db/with-imp-transaction';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { StorageBackend } from '../../../vm/storage/storage-backend';
import { toStageKey } from '../../../vm/storage/to-stage-key';
import { ArtifactCreateParamsSchema } from './artifact-create-params-schema';
import { buildOperationHolder } from './build-operation-holder';
import { ARTIFACT_CREATE_KIND } from './constants';
import { parseStoredTag } from './parse-stored-tag';
import { readArtifact } from './read-artifact';
import { removeOperationHolder } from './remove-operation-holder';
import type { ArtifactCreateParams, ArtifactRefusal, HoldArtifactResult } from './types';
import { writeHolder } from './write-holder';
import { writeImageRow } from './write-image-row';
import { writeTag } from './write-tag';

interface ArtifactOperationDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<
    StorageBackend,
    'writeArtifactTree' | 'captureArtifactDisk' | 'renameArtifact' | 'removeArtifact' | 'openPart'
  >;

  // writes the root filesystem of a tar into the staged folder, with the image's OCI config when
  // the tar is an image's
  readonly writeTree: (path: string, directory: string, config: JsonValue | null) => Promise<void>;

  // writes finished files into the staged folder
  readonly writeFiles: (disk: string, directory: string) => Promise<void>;

  readonly now: () => number;
}

interface ArtifactOperation {
  readonly definition: OperationDefinition<ArtifactCreateParams, ImpTransaction>;

  // Only the caller in this process that waits on an artifact holds the guest's freeze, so no
  // other create of a disk may capture.
  readonly markLive: (artifactId: string) => void;
  readonly forgetLive: (artifactId: string) => void;

  // Hands over, once, the refusal that the artifact's last failed write hit.
  readonly takeRefusal: (artifactId: string) => ArtifactRefusal | null;

  // Hands over, once, the error that the artifact's capture threw, so the caller that waits on it
  // in this process gets the error itself, with its code.
  readonly takeFailure: (artifactId: string) => unknown;
}

const SLOW_CAPTURE_MS = 1000;
const CaptureResultSchema = z.object({ sizeBytes: z.number() });

// Capture cannot rerun after a restart: a rerun would capture a later disk with no freeze held.
export function createArtifactOperation(deps: Readonly<ArtifactOperationDeps>): ArtifactOperation {
  const live = new Set<string>();
  const refusals = new Map<string, ArtifactRefusal>();
  const failures = new Map<string, unknown>();

  const requireHeld = (artifactId: string, result: HoldArtifactResult): void => {
    if (result.kind === 'refused') {
      refusals.set(artifactId, result.refusal);
      throw new Error(`the hold was refused: ${result.refusal.code}`);
    }
  };

  const dropFiles = async (operationId: string, params: ArtifactCreateParams): Promise<void> => {
    await deps.storage.removeArtifact(toStageKey(operationId));

    // a commit that failed after its rename leaves the files at the key, with no row to name them
    if ((await readArtifact(deps.db, params.artifactId)) === undefined) {
      await deps.storage.removeArtifact(params.artifactId);
    }
  };

  const readCaptureBytes = async (operationId: string): Promise<number> => {
    const operation = await readOperation(deps.db, operationId);

    return CaptureResultSchema.parse(operation?.result).sizeBytes;
  };

  const captureSource = (operationId: string, params: ArtifactCreateParams): Promise<number> => {
    const stage = toStageKey(operationId);

    return match(params.source)
      .with({ kind: 'imp-disk' }, (disk) => deps.storage.captureArtifactDisk(stage, disk.impId))
      .with({ kind: 'tar' }, (tar) =>
        deps.storage.writeArtifactTree(stage, (directory) =>
          deps.writeTree(tar.path, directory, tar.config),
        ),
      )
      .with({ kind: 'files' }, (files) =>
        deps.storage.writeArtifactTree(stage, (directory) =>
          deps.writeFiles(files.parts.disk, directory),
        ),
      )
      .exhaustive();
  };

  const definition = defineOperation<ArtifactCreateParams, ImpTransaction>({
    kind: ARTIFACT_CREATE_KIND,
    parseParams: (value) => ArtifactCreateParamsSchema.parse(value),
    steps: {
      capture: {
        onRestart: 'fail',
        start: (ctx) => {
          if (ctx.params.source.kind === 'imp-disk' && !live.has(ctx.params.artifactId)) {
            return Promise.reject(
              new Error(`no caller of this process holds the freeze for ${ctx.params.artifactId}`),
            );
          }

          return Promise.resolve(undefined);
        },
        run: async (ctx) => {
          const params = ctx.params;

          // the undo record first: every cut after it runs the undo, which drops what follows
          await ctx.writeUndo({});

          if (params.parentId !== null) {
            const parentId = params.parentId;

            const held = await withImpTransaction(deps.db, (trx) =>
              writeHolder(trx, parentId, buildOperationHolder(ctx.operationId)),
            );

            requireHeld(params.artifactId, held);
          }

          const startedAtMs = performance.now();

          const sizeBytes = await captureSource(ctx.operationId, params).catch((error: unknown) => {
            failures.set(params.artifactId, error);
            throw error;
          });

          if (params.configPath !== null) {
            const disk = await deps.storage.openPart(toStageKey(ctx.operationId), 'disk');

            await copyFile(params.configPath, join(dirname(disk), 'config.json'));
          }

          const durationMs = Math.round(performance.now() - startedAtMs);

          if (durationMs > SLOW_CAPTURE_MS) {
            getImpdLogger('artifact').info(
              'artifact {artifactId}: the capture took {durationMs} ms',
              { artifactId: params.artifactId, durationMs },
            );
          }

          return { result: { sizeBytes } };
        },
        undo: async (ctx) => {
          await dropFiles(ctx.operationId, ctx.params);
          await removeOperationHolder(deps.db, ctx.operationId);
        },
      },

      // The row and the end of the step commit together, so a commit that a restart finds running
      // has no row, and its rename finds the files already moved.
      commit: {
        onRestart: 'unknown',
        resolve: () => Promise.resolve('rerun'),
        run: async (ctx) => {
          const params = ctx.params;

          const sizeBytes = await readCaptureBytes(ctx.operationId);

          await deps.storage.renameArtifact(toStageKey(ctx.operationId), params.artifactId);

          const at = params.createdAtMs ?? deps.now();
          const tagAt = deps.now();

          return {
            write: async (trx) => {
              await trx
                .insertInto('artifacts')
                .values({
                  id: params.artifactId,
                  kind: params.kind,
                  origin_imp_id: params.origin?.impId ?? null,
                  parent_id: params.parentId,
                  storage_key: params.artifactId,
                  digest: null,
                  seal_error: null,
                  source_digest: null,
                  state: 'ready',
                  parts: JSON.stringify(['disk']),
                  meta: params.meta === null ? null : JSON.stringify(params.meta),
                  size_bytes: sizeBytes,
                  created_at: at,
                  last_used_at: at,
                })
                .execute();

              if (params.kind === 'image' || params.kind === 'template') {
                await writeImageRow(trx, params, at);
              }

              const ownHold = await writeHolder(
                trx,
                params.artifactId,
                buildOperationHolder(ctx.operationId),
              );

              requireHeld(params.artifactId, ownHold);

              if (params.parentId !== null) {
                const parentHold = await writeHolder(
                  trx,
                  params.parentId,
                  `artifact:${params.artifactId}`,
                );

                requireHeld(params.artifactId, parentHold);
              }

              if (params.tag !== null) {
                const tagHold = await writeTag(trx, params.artifactId, parseStoredTag(params.tag), {
                  ref: params.tag.ref,
                  atMs: tagAt,
                });

                requireHeld(params.artifactId, tagHold);
              }

              if (params.holder !== null) {
                const callerHold = await writeHolder(trx, params.artifactId, params.holder);

                requireHeld(params.artifactId, callerHold);
              }
            },
          };
        },
      },

      // A live caller drops the holder after it reads the row, so retention cannot take an untagged
      // row first.
      release: {
        onRestart: 'rerun',
        run: async (ctx) => {
          if (!live.has(ctx.params.artifactId)) {
            await removeOperationHolder(deps.db, ctx.operationId);
          }

          return {};
        },
      },
    },
  });

  return {
    definition,
    markLive: (artifactId) => {
      live.add(artifactId);
    },
    forgetLive: (artifactId) => {
      live.delete(artifactId);
    },
    takeRefusal: (artifactId) => {
      const refusal = refusals.get(artifactId) ?? null;

      refusals.delete(artifactId);

      return refusal;
    },
    takeFailure: (artifactId) => {
      const failure = failures.get(artifactId);

      failures.delete(artifactId);

      return failure;
    },
  };
}
