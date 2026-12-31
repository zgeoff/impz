import type { Imp } from '@impz/api';
import { toTagged } from '@zgeoff/std';
import type { createPausedCapture } from '../../core/capture/create-paused-capture';
import type { createSyncedDiskCapture } from '../../core/capture/create-synced-disk-capture';
import { toCreateParams } from '../../core/create/to-create-params';
import type { RunCreateRequest } from '../../core/create/types';
import type { Files, Hold } from '../../core/files/types';
import type { Transactions } from '../../core/tables/create-transactions';
import type { FilesID } from '../../core/tables/types';
import type { HeldRecord } from '../../core/turns/types';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpQueries } from '../../platform/db/open-database';
import { formatImpTarget, readImpByTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { ServicePorts } from '../../platform/db/service-ports-schema';
import type { GuestLink } from '../../platform/db/slot-lease';
import type { LiveCredential, RequireLiveCredential } from '../../platform/db/types';
import {
  buildInvalidStateError,
  buildNotFoundError,
} from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { requireCopySource } from './require-copy-source';
import { resolveForkInput } from './resolve-fork-input';
import type { ForkInputDeps } from './resolve-fork-input';
import { toCopyTarget } from './to-copy-target';
import type { ForkRequest, ForkedImp } from './types';

type ForkInput = Awaited<ReturnType<typeof resolveForkInput>>['input'];

// the saved files that the fork is made from
interface SavedFiles {
  readonly diskFiles: { readonly id: string; readonly diskBytes: number };

  // the memory that goes with the disk, for a fork that starts asleep
  readonly memoryFiles?: { readonly id: string; readonly link: GuestLink };
}

interface FoundCheckpoint {
  readonly id: string;
  readonly diskBytes: number;
  readonly storageKey: string;
}

export interface ForkDeps extends ForkInputDeps {
  // Refuses while an address of a service changes, and keeps each as it is while the hold is open
  readonly holdServicePorts: ((id: string, hold: DisposableStack) => Promise<ServicePorts>) | null;
  readonly withImp: <T>(target: ImpTarget, action: (imp: HeldRecord) => Promise<T>) => Promise<T>;
  readonly requireCreatable: (input: ForkInput) => Promise<void>;
  readonly runCreate: (request: RunCreateRequest<ForkInput & SavedFiles>) => Promise<ImpRecord>;
  readonly toApi: (imp: ImpRecord) => Promise<Imp>;
  readonly captureDisk: ReturnType<typeof createSyncedDiskCapture>;

  // Captures the memory of a running imp with its disk. Refuses memory that no other imp could wake
  // with, before the imp pauses.
  readonly capturePaused: ReturnType<typeof createPausedCapture>;

  // finds a checkpoint of the imp by its ID or its label
  readonly findCheckpoint: (
    db: ImpQueries,
    impID: string,
    ref: string,
  ) => Promise<FoundCheckpoint | undefined>;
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
  readonly input: ForkInput & SavedFiles;
}

// Copies the source's disk, and its memory when the request asks, into saved files, and then
// creates an imp from them. Each step holds one imp, and the source is free again before the new
// imp exists.
export function createFork(deps: ForkDeps) {
  const requireCheckpoint = async (
    db: ImpQueries,
    impID: string,
    ref: string,
  ): Promise<FoundCheckpoint> => {
    const checkpoint = await deps.findCheckpoint(db, impID, ref);

    if (checkpoint === undefined) {
      throw buildNotFoundError('checkpoint', ref);
    }

    return checkpoint;
  };

  const createImp = async (
    request: Readonly<ForkRequest>,
    source: ForkSource,
  ): Promise<ForkedImp> => {
    const fork = await deps.runCreate({
      params: toCreateParams({
        source: formatImpTarget(request.source),
        name: request.name,
        checkpoint: request.checkpoint,
        memory: request.memory,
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

      if (imp.state === 'creating') {
        throw buildInvalidStateError(
          imp.state,
          ['running', 'sleeping', 'stopped', 'error'],
          'fork',
        );
      }

      const servicePorts =
        deps.holdServicePorts === null
          ? imp.servicePorts
          : await deps.holdServicePorts(imp.id, portsHold);

      if (request.memory === true && imp.state !== 'running') {
        throw new ImpdError('INVALID_STATE', {
          message: 'a fork with memory needs a running imp: start it first, or fork its disk',
          data: { state: imp.state, allowed: ['running'] },
        });
      }

      const resolved = await resolveForkInput(deps, request, imp, servicePorts);

      await deps.requireCreatable(resolved.input);

      const files = {
        id: filesId,
        kind: 'template' as const,
        isHidden: true,
        holds: [{ holder: deps.hold.holder, label: null }],
        principal: 'impd',
      };

      const source = { id: imp.id, left: resolved.copy.left };
      const input = { ...resolved.input, diskFiles: { id: filesId, diskBytes: imp.diskBytes } };

      if (request.memory !== true) {
        await deps.captureDisk(imp, files);

        return { ...source, input };
      }

      const saved = await deps.capturePaused(imp, { ...files, trigger: 'memory fork' });

      return {
        ...source,
        input: { ...input, memoryFiles: { id: saved.memoryID, link: saved.link } },
      };
    });

  const forkCapture = async (request: Readonly<ForkRequest>): Promise<ForkedImp> => {
    const filesId = toTagged<FilesID>(`tpl-${Bun.randomUUIDv7()}`);
    const saved = [filesId];

    try {
      const source = await captureSource(request, filesId);

      const memory = source.input.memoryFiles;

      if (memory !== undefined) {
        saved.push(toTagged<FilesID>(memory.id));
      }

      return await createImp(request, source);
    } finally {
      await deps.transact(async (trx) => {
        for (const id of saved) {
          await deps.dropFiles(trx, deps.hold, id);
        }
      });
    }
  };

  // The checkpoint's files are there already, so the source is only read. The transaction that makes
  // the fork reads the checkpoint again and holds it.
  const forkCheckpoint = async (
    request: Readonly<ForkRequest>,
    ref: string,
  ): Promise<ForkedImp> => {
    if (request.memory === true) {
      throw new ImpdError('BAD_REQUEST', {
        message: 'a memory fork copies a running imp; it takes no checkpoint',
      });
    }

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

    const resolved = await resolveForkInput(deps, request, imp, imp.servicePorts);

    const input = {
      ...resolved.input,
      diskFiles: checkpoint,
      checkCopySource: async (queries: ImpQueries, caller: LiveCredential | undefined) => {
        await resolved.input.checkCopySource(queries, caller);

        await requireCheckpoint(queries, imp.id, checkpoint.id);
      },
    };

    await deps.requireCreatable(input);

    return createImp(request, { id: imp.id, left: resolved.copy.left, input });
  };

  return (request: Readonly<ForkRequest>): Promise<ForkedImp> =>
    request.checkpoint === undefined
      ? forkCapture(request)
      : forkCheckpoint(request, request.checkpoint);
}
