import type { Imp } from '@impz/api';
import { toTagged } from '@zgeoff/std';
import type { createSyncedDiskCapture } from '../../core/capture/create-synced-disk-capture';
import { toCreateParams } from '../../core/create/to-create-params';
import type { RunCreateRequest } from '../../core/create/types';
import type { Files, Hold } from '../../core/files/types';
import type { Transactions } from '../../core/tables/create-transactions';
import type { FilesID } from '../../core/tables/types';
import type { HeldRecord } from '../../core/turns/types';
import { readCheckpoint } from '../../platform/db/checkpoint-record';
import type { CheckpointRecord } from '../../platform/db/checkpoint-record';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpQueries } from '../../platform/db/open-database';
import { formatImpTarget, readImpByTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { LiveCredential, RequireLiveCredential } from '../../platform/db/types';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { requireCopySource } from './require-copy-source';
import { resolveForkInput } from './resolve-fork-input';
import { resolveLiveForkInput } from './resolve-live-fork-input';
import { toCopyTarget } from './to-copy-target';
import type { ForkRequest, ForkedImp, LiveForkDeps } from './types';

type ForkInput = Awaited<ReturnType<typeof resolveForkInput>>['input'];

// the saved files that the fork's disk is copied from
interface DiskFiles {
  readonly diskFiles: Pick<CheckpointRecord, 'id' | 'diskBytes'>;
}

export interface DiskForkDeps extends LiveForkDeps {
  readonly withImp: <T>(target: ImpTarget, action: (imp: HeldRecord) => Promise<T>) => Promise<T>;
  readonly requireCreatable: (input: ForkInput) => Promise<void>;
  readonly runCreate: (request: RunCreateRequest<DiskFiles & ForkInput>) => Promise<ImpRecord>;
  readonly toApi: (imp: ImpRecord) => Promise<Imp>;
  readonly captureDisk: ReturnType<typeof createSyncedDiskCapture>;
  readonly readPartState: StorageBackend['readPartState'];
  readonly dropFiles: Files['dropFiles'];
  readonly transact: Transactions['transact'];

  // keeps a capture until the new imp holds it; a restart drops what a cut fork left under it
  readonly hold: Hold;
  readonly requireLiveCredential: RequireLiveCredential;
  readonly now: () => number;
}

interface ForkSource {
  readonly id: string;
  readonly left: ForkedImp['left'];
  readonly input: DiskFiles & ForkInput;
}

// Copies the source's disk into saved files, and then creates an imp from them. Each step holds one
// imp, and the source is free again before the new imp exists.
export function createDiskFork(deps: DiskForkDeps) {
  const createFork = async (
    request: Readonly<ForkRequest>,
    source: ForkSource,
  ): Promise<ForkedImp> => {
    const fork = await deps.runCreate({
      params: toCreateParams({
        source: formatImpTarget(request.source),
        name: request.name,
        checkpoint: request.checkpoint,
        project: request.project,
        labels: request.labels,
      }),
      principal: request.source.caller?.id ?? null,
      readInput: () => Promise.resolve(source.input),
    });

    const imp = await deps.toApi(fork);

    return { imp, sourceId: source.id, left: source.left };
  };

  const captureSource = (request: Readonly<ForkRequest>, filesId: FilesID): Promise<ForkSource> =>
    deps.withImp(toCopyTarget(request.source), async (imp) => {
      using portsHold = new DisposableStack();

      const resolved = await resolveLiveForkInput(deps, request, imp, portsHold);

      await deps.requireCreatable(resolved.input);

      await deps.captureDisk(imp, {
        id: filesId,
        kind: 'template',
        isHidden: true,
        holds: [{ holder: deps.hold.holder, label: null }],
        principal: 'impd',
      });

      return {
        id: imp.id,
        left: resolved.copy.left,
        input: {
          ...resolved.input,
          diskFiles: { id: filesId, diskBytes: imp.diskBytes },
        },
      };
    });

  const forkCapture = async (request: Readonly<ForkRequest>): Promise<ForkedImp> => {
    const filesId = toTagged<FilesID>(`tpl-${Bun.randomUUIDv7()}`);

    try {
      const source = await captureSource(request, filesId);

      return await createFork(request, source);
    } finally {
      await deps.transact((trx) => deps.dropFiles(trx, deps.hold, filesId));
    }
  };

  // The checkpoint's files are there already, so the source is only read. The transaction that makes
  // the fork reads the checkpoint again and holds it.
  const forkCheckpoint = async (
    request: Readonly<ForkRequest>,
    ref: string,
  ): Promise<ForkedImp> => {
    const target = request.source;

    const live =
      target.caller === undefined
        ? undefined
        : await deps.requireLiveCredential(deps.db, target.caller, deps.now());

    const found = await readImpByTarget(deps.db, target);

    const imp = requireCopySource(target, found, live);

    const checkpoint = await requireCheckpoint(deps.db, imp.id, ref);
    const diskState = await deps.readPartState(checkpoint.storageKey, 'disk');

    if (diskState === 'missing') {
      throw new ImpdError('FILES_MISSING', {
        message: `Checkpoint ${checkpoint.id} has no disk to fork.`,
      });
    }

    const resolved = await resolveForkInput(deps.db, request, imp, imp.servicePorts);

    const input = {
      ...resolved.input,
      diskFiles: checkpoint,
      checkCopySource: async (queries: ImpQueries, caller: LiveCredential | undefined) => {
        await resolved.input.checkCopySource(queries, caller);

        await requireCheckpoint(queries, imp.id, checkpoint.id);
      },
    };

    await deps.requireCreatable(input);

    return createFork(request, { id: imp.id, left: resolved.copy.left, input });
  };

  return (request: Readonly<ForkRequest>): Promise<ForkedImp> =>
    request.checkpoint === undefined
      ? forkCapture(request)
      : forkCheckpoint(request, request.checkpoint);
}

async function requireCheckpoint(
  db: ImpQueries,
  impId: string,
  ref: string,
): Promise<CheckpointRecord> {
  const checkpoint = await readCheckpoint(db, impId, ref);

  if (checkpoint === undefined) {
    throw buildNotFoundError('checkpoint', ref);
  }

  return checkpoint;
}
