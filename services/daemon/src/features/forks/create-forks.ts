import { isDeepStrictEqual } from 'node:util';
import { toTagged } from '@zgeoff/std';
import type { Handlers } from '../../api/types';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { FilesID, Trx } from '../../core/tables/types';
import { pickSourceRefusal } from './pick-source-refusal';
import type {
  Caller,
  CreatedFork,
  FilledForkInput,
  ForkDeps,
  ForkInput,
  SourceCopy,
} from './types';

type ForkHandler = Handlers<'forks'>['imps']['fork'];

type ForkRequest = Parameters<ForkHandler>[0];

interface CopiedSource {
  readonly copy: SourceCopy['copy'];
  readonly input: FilledForkInput;
}

// Copies the source's disk, and its memory when the call asks, into saved files, and then creates an
// imp from them. Each step holds one imp, and the source is free again before the fork exists.
export function createForks(deps: ForkDeps) {
  const createFork = async (
    request: ForkRequest,
    call: Caller,
    source: CopiedSource,
    checkFiles: (trx: Trx) => Promise<Refused | null>,
  ): Promise<CreatedFork | Refused> => {
    const made = await deps.createImp({
      input: source.input,
      asked: request,
      source: call.imp,
      recordFork: call.recordImp,
      checkSource: async (trx) => {
        const current = await deps.readImp(call.impID, trx);

        if (current === null) {
          return buildSourceChanged(request.source);
        }

        // the caller's right to copy the source as it is now
        const imp = await deps.writeImp(trx, { id: call.impID, by: call.by }, {});

        if (isRefused(imp)) {
          return imp;
        }

        const copied = source.copy.definition;

        return imp.project === copied.project && isDeepStrictEqual(imp.labels, copied.labels)
          ? checkFiles(trx)
          : buildSourceChanged(request.source);
      },
    });

    return isRefused(made) ? made : { id: made.id, left: [...source.copy.left, ...made.left] };
  };

  const buildInput = (source: SourceCopy, request: ForkRequest, call: Caller): ForkInput => {
    const caller = call.caller.principal;
    const definition = source.copy.definition;

    return {
      source,
      given: {
        name: request.name,
        owner: deps.toOwner(caller),
        project: request.project === undefined ? definition.project : request.project,
        labels: request.labels ?? definition.labels,
      },
      caller,
    };
  };

  const captureSource = (
    request: ForkRequest,
    call: Caller,
    id: FilesID,
  ): Promise<CopiedSource | Refused> =>
    deps.withSource({ ...call, reference: request.source }, async (held) => {
      const source = await held.exportCopy();

      if (isRefused(source)) {
        return source;
      }

      const refusal = pickSourceRefusal(held.state, request.memory);

      if (refusal !== null) {
        return refusal;
      }

      const input = buildInput(source, request, call);

      const unmade = await deps.checkCreatable(input);

      if (unmade !== null) {
        return unmade;
      }

      const files = await held.capture({ id, hold: deps.hold, hasMemory: request.memory });

      return { copy: source.copy, input: { ...input, ...files } };
    });

  const forkSource = async (request: ForkRequest, call: Caller): Promise<CreatedFork | Refused> => {
    const id = toTagged<FilesID>(`tpl-${Bun.randomUUIDv7()}`);
    const saved = [id];

    try {
      // the caller follows the fork, and sees no operation of the copy
      const source = await deps.runApart(() => captureSource(request, call, id));

      if (isRefused(source)) {
        return source;
      }

      const memory = source.input.memoryFiles;

      if (memory !== undefined) {
        saved.push(toTagged<FilesID>(memory.id));
      }

      return await createFork(request, call, source, () => Promise.resolve(null));
    } finally {
      // the fork has its own holds by now
      await deps.transact(async (trx) => {
        for (const each of saved) {
          await deps.files.dropFiles(trx, deps.hold, each);
        }

        return null;
      });
    }
  };

  // The checkpoint's files are there already, so the source is only read. The transaction that makes
  // the fork finds the checkpoint again and holds it.
  const forkCheckpoint = async (
    request: ForkRequest,
    call: Caller,
    ref: string,
  ): Promise<CreatedFork | Refused> => {
    const source = await deps.readSource(call);

    if (isRefused(source)) {
      return source;
    }

    const checkpoint = await deps.readCheckpoint(call.impID, ref);

    if (checkpoint === undefined) {
      return buildMissing(ref);
    }

    const diskState = await deps.readDiskState(checkpoint.storageKey);

    if (diskState === 'missing') {
      return buildRefused('FILES_MISSING', `Checkpoint ${checkpoint.id} has no disk to fork.`);
    }

    const input = buildInput(source, request, call);

    const unmade = await deps.checkCreatable(input);

    if (unmade !== null) {
      return unmade;
    }

    const diskFiles = { id: checkpoint.id, diskBytes: checkpoint.diskBytes };
    const copied = { copy: source.copy, input: { ...input, diskFiles } };

    return createFork(request, call, copied, async (trx) => {
      const current = await deps.readCheckpoint(call.impID, checkpoint.id, trx);

      return current === undefined ? buildMissing(ref) : null;
    });
  };

  const forkImp = (request: ForkRequest, call: Caller): Promise<CreatedFork | Refused> => {
    const ref = request.checkpoint;

    if (ref === undefined) {
      return forkSource(request, call);
    }

    return request.memory
      ? Promise.resolve(
          buildRefused('BAD_REQUEST', 'a memory fork copies a running imp; it takes no checkpoint'),
        )
      : forkCheckpoint(request, call, ref);
  };

  const fork: ForkHandler = async (request, call) => {
    const begun = await deps.begin(call.caller.principal.id, () => forkImp(request, call));

    return call.answer(begun, async (made) => {
      const view = await call.showImp(made.id);

      return { ...view, left: made.left };
    });
  };

  const procedures: Handlers<'forks'> = { imps: { fork } };

  return {
    name: 'forks' as const,
    procedures,
    flags: { memoryForks: deps.hasMemoryForks },

    // No call is left that could use the captures of forks that a restart cut. The core has finished
    // or dropped each capture by now.
    afterImps: async () => {
      await deps.transact(async (trx) => {
        await deps.files.dropFiles(trx, deps.hold);

        return null;
      });
    },
  };
}

function buildSourceChanged(source: string): Refused {
  return buildRefused('CONFLICT', `imp ${source} changed during the fork; the fork was not made`, {
    kind: 'imp',
    name: source,
  });
}

// An imp call takes a NOT_FOUND without data for its missing imp, so this names the checkpoint.
function buildMissing(ref: string): Refused {
  return buildRefused('NOT_FOUND', `checkpoint ${ref} not found`, {
    kind: 'checkpoint',
    name: ref,
  });
}
