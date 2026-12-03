import { defineOperation, readOperation } from '@impz/durable';
import type { OperationDefinition } from '@impz/durable';
import { match } from 'ts-pattern';
import * as z from 'zod';
import type { ImpDatabase } from '../../../platform/db/open-database';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { StorageBackend } from '../storage-backend';
import {
  ARTIFACT_CREATE_KIND,
  ArtifactCreateParamsSchema,
  toStageKey,
} from './artifact-create-params';
import type { ArtifactCreateParams } from './artifact-create-params';
import { parseStoredTag } from './parse-stored-tag';
import { readArtifact } from './read-artifact';
import { removeOperationHolder } from './remove-operation-holder';
import { writeHolder } from './write-holder';
import { writeTag } from './write-tag';

export interface ArtifactOperationDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<
    StorageBackend,
    'writeArtifactTree' | 'captureArtifactDisk' | 'renameArtifact' | 'removeArtifact'
  >;

  // writes the files of a `tar` source into the staged directory
  readonly writeTree: (path: string, directory: string) => Promise<void>;

  // stamps the row's times
  readonly now: () => number;
}

interface ArtifactOperation {
  readonly definition: OperationDefinition<ArtifactCreateParams, ImpTransaction>;
}

const CaptureResultSchema = z.object({ sizeBytes: z.number() });

// Capture is the only step that cannot rerun: a rerun would capture a later disk with no freeze
// held. Commit renames the staged files to the storage key, then writes the row with its tag or
// holder in one transaction.
export function createArtifactOperation(deps: Readonly<ArtifactOperationDeps>): ArtifactOperation {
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

  const definition = defineOperation<ArtifactCreateParams, ImpTransaction>({
    kind: ARTIFACT_CREATE_KIND,
    parseParams: (value) => ArtifactCreateParamsSchema.parse(value),
    steps: {
      capture: {
        onRestart: 'fail',

        // a parent that the create reads is held until the operation ends
        start: (ctx) => {
          const parentId = ctx.params.parentId;

          if (parentId === null) {
            return Promise.resolve(undefined);
          }

          return Promise.resolve((trx: ImpTransaction) =>
            writeHolder(trx, parentId, holdOperation(ctx.operationId)),
          );
        },
        run: async (ctx) => {
          const stage = toStageKey(ctx.operationId);
          const source = ctx.params.source;

          await ctx.writeUndo({});

          const sizeBytes = await match(source)
            .with({ kind: 'imp-disk' }, (disk) =>
              deps.storage.captureArtifactDisk(stage, disk.impId),
            )
            .with({ kind: 'tar' }, (tar) =>
              deps.storage.writeArtifactTree(stage, (directory) =>
                deps.writeTree(tar.path, directory),
              ),
            )
            .exhaustive();

          return { result: { sizeBytes } };
        },
        undo: async (ctx) => {
          await dropFiles(ctx.operationId, ctx.params);
          await removeOperationHolder(deps.db, ctx.operationId);
        },
      },

      // Unknown: the rename and the row are two effects, and a cut between them leaves the row
      // missing. The row says the step is done; with no row, it runs again, and its rename finds
      // the files already moved.
      commit: {
        onRestart: 'unknown',
        resolve: async (ctx) =>
          (await readArtifact(deps.db, ctx.params.artifactId)) === undefined
            ? 'rerun'
            : 'succeeded',
        run: async (ctx) => {
          const params = ctx.params;

          if ((await readArtifact(deps.db, params.artifactId)) !== undefined) {
            return {};
          }

          const sizeBytes = await readCaptureBytes(ctx.operationId);

          await deps.storage.renameArtifact(toStageKey(ctx.operationId), params.artifactId);

          const at = deps.now();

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

              await writeHolder(trx, params.artifactId, holdOperation(ctx.operationId));

              // the child's hold keeps its parent's files while the child needs them
              if (params.parentId !== null) {
                await writeHolder(trx, params.parentId, `artifact:${params.artifactId}`);
              }

              if (params.tag !== null) {
                await writeTag(trx, params.artifactId, parseStoredTag(params.tag));
              }

              if (params.holder !== null) {
                await writeHolder(trx, params.artifactId, params.holder);
              }
            },
          };
        },
      },

      // Rerun: dropping a hold that is gone does nothing.
      release: {
        onRestart: 'rerun',
        run: async (ctx) => {
          await removeOperationHolder(deps.db, ctx.operationId);

          return {};
        },
      },
    },
  });

  return { definition };
}

function holdOperation(operationId: string): string {
  return `operation:${operationId}`;
}
