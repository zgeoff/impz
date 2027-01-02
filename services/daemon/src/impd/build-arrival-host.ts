import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { toCreateParams } from '../core/create/to-create-params';
import type { RunCreateRequest } from '../core/create/types';
import type { ImpCopy } from '../core/definition/export-imp';
import { parseCopy } from '../core/definition/parse-copy';
import { RefusalError } from '../core/errors/refusal-error';
import type { ClaimToken } from '../core/rows/types';
import { withImpSavepoint } from '../core/rows/with-imp-transaction';
import { writeMovedBootRows } from '../core/state/list-cold-boots';
import { buildRefused, isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import type { ImpID } from '../core/tables/types';
import type { HeldImp } from '../core/turns/types';
import { readStoredImp } from '../core/write-imp/read-stored-imp';
import type { StoredImp } from '../core/write-imp/stored-imp';
import type { ImpDatabase, ImpTransaction } from '../platform/db/open-database';
import { ImpdError } from '../platform/errors/impd-error';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { Grants } from '../services/secrets-and-grants/grants/types';
import type { HostIdentity } from '../vm/sleep/vm-identity';
import { isRoomFailure } from '../vm/storage/is-room-failure';
import type { ArrivalHost, ArrivedImp, WantedName } from './assemble-moves';
import { buildArrivedInput } from './build-arrived-input';
import type { CheckpointCore } from './build-checkpoint-deps';
import { collectLostGrants } from './collect-lost-grants';
import type { createGrantCopies } from './create-grant-copies';
import type { AbsentImage } from './images/image-record';
import { readImageInUse } from './images/read-image-in-use';
import { makeRemoveClaimedImp } from './make-remove-claimed-imp';
import { readMoveFacts } from './read-move-facts';

type ArrivedInput = ReturnType<typeof buildArrivedInput> & {
  readonly onInserted: (trx: ImpTransaction, imp: StoredImp) => Promise<Refused | null>;
};

export interface ArrivalParts {
  readonly db: ImpDatabase;
  readonly now: () => number;
  readonly imps: {
    readonly withImpId: <T>(
      id: string,
      action: (imp: HeldImp | undefined) => Promise<T>,
      options: Readonly<{ token: ClaimToken }>,
    ) => Promise<T | Refused>;
    readonly destroyImpId: (id: string, token?: ClaimToken) => Promise<Refused | null>;
  };
  readonly creates: {
    readonly checkCreatable: (
      input: WantedName & { readonly image: AbsentImage },
    ) => Promise<Refused | null>;
    readonly runCreate: (request: RunCreateRequest<ArrivedInput>) => Promise<unknown>;
  };
  readonly checkpoints: {
    readonly writeCopied: (
      trx: ImpTransaction,
      impID: string,
      checkpoint: Readonly<{ id: string; label: string | null }>,
      atMs: number,
    ) => Promise<void>;
  };
  readonly grants: Pick<Grants, 'applyGrants' | 'dropGrants' | 'readCopied'>;
  readonly grantCopies: Pick<ReturnType<typeof createGrantCopies>, 'writeCopied'>;
  readonly memory: Pick<ArrivalHost, 'createMemory' | 'removeCutMemory'>;
  readonly readIdentity: () => HostIdentity;

  // hears that an imp and its disk came
  readonly onCreated: () => void;
}

// What the core and the services do for an imp that a move brings
export function buildArrivalHost(
  config: Parameters<typeof readMoveFacts>[0],
  core: Pick<CheckpointCore, 'imps' | 'transact'>,
  parts: ArrivalParts,
): ArrivalHost {
  const writeParts = async (
    connection: ImpTransaction,
    created: StoredImp,
    copy: ImpCopy<'same'>,
    arrived: ArrivedImp,
  ): Promise<Refused | null> => {
    await writeMovedBootRows(connection, created.id, copy.definition.coldBoots);

    for (const checkpoint of copy.parts.checkpoints?.list ?? []) {
      const saved = { id: checkpoint.files, label: checkpoint.label };

      await parts.checkpoints.writeCopied(connection, created.id, saved, parts.now());
    }

    const grants = copy.parts.grants;

    invariant(grants, 'a move carries the grants of its imp');

    const token = arrived.claim.token;

    const skipped = await parts.grantCopies.writeCopied(connection, created.id, grants, token);

    if (isRefused(skipped)) {
      return skipped;
    }

    const left = [
      ...copy.left,
      ...skipped.map((grant) => ({ what: `grant ${grant.secret}`, why: grant.reason })),
    ];

    return withImpSavepoint(connection, (active) =>
      core.transact(async (trx) => {
        await arrived.also(trx, left);

        return null;
      }, active),
    );
  };

  const readInput = async (copy: ImpCopy<'same'>, arrived: ArrivedImp): Promise<ArrivedInput> => {
    const definition = copy.definition;

    const image = await readImageInUse(parts.db, [definition.imageDigest], parts.now());

    return {
      ...buildArrivedInput({
        copy,
        arrived,
        arch: config.guestArch,
        imageArtifactId: image?.id ?? null,
        onUnknownPolicy: (mode) => {
          getImpdLogger('move')
            .with({ imp: definition.name })
            .warning('unknown egress policy {egressPolicy}; imported as none', {
              egressPolicy: JSON.stringify(mode),
            });
        },
      }),
      onInserted: (connection, created) => writeParts(connection, created, copy, arrived),
    };
  };

  // Finds the imp of an earlier try. impd finishes a create that a restart cut, or removes its imp,
  // under the imp's turn, so this waits for that turn.
  const readIsMade = (arrived: ArrivedImp): Promise<boolean | Refused> =>
    parts.imps.withImpId(
      arrived.id,
      (imp) => {
        invariant(
          imp === undefined || imp.state === 'stopped' || imp.state === 'sleeping',
          `the create of the arriving imp ${arrived.id} has not ended`,
        );

        return Promise.resolve(imp !== undefined);
      },
      { token: arrived.claim.token },
    );

  const createImp = async (arrived: ArrivedImp): Promise<Refused | null> => {
    const copy = parseCopy('same', { json: arrived.copy });

    if (isRefused(copy)) {
      return copy;
    }

    const isMade = await readIsMade(arrived);

    if (isRefused(isMade)) {
      return toSettledRefusal(isMade);
    }

    if (isMade) {
      return null;
    }

    const definition = copy.definition;

    const made = await parts.creates.runCreate({
      params: toCreateParams({
        name: definition.name,
        project: definition.project,
        labels: definition.labels,
      }),
      principal: null,
      ...(arrived.notes === null && { start: 'stopped' as const }),
      readInput: () => readInput(copy, arrived),
    });

    if (isRefused(made)) {
      return toSettledRefusal(made);
    }

    parts.onCreated();

    return null;
  };

  return {
    readImp: async (id) => {
      const found = await readStoredImp(parts.db, id);

      return found ?? null;
    },
    writeImp: core.imps.writeImp,
    checkName: (wanted) =>
      withSettledRefusal(async () => {
        const refused = await parts.creates.checkCreatable({
          ...wanted,

          // the source compares the architectures, and the disk comes with the imp
          image: { kind: 'absent', name: 'arriving', digest: '', arch: config.guestArch },
        });

        return refused === null ? null : toSettledRefusal(refused);
      }),
    readHostFacts: () => readMoveFacts(config, parts.readIdentity()),
    checkCopy: (json) => {
      const copy = parseCopy('same', { json });

      return isRefused(copy) ? copy : null;
    },
    createMemory: parts.memory.createMemory,
    removeCutMemory: parts.memory.removeCutMemory,
    createImp: (arrived) => withSettledRefusal(() => createImp(arrived)),
    removeImp: makeRemoveClaimedImp(parts.imps),
    narrowImp: async (trx, imp, rights) => {
      const copy = parseCopy('same', { json: rights });

      if (isRefused(copy)) {
        return copy;
      }

      const held = await parts.grants.readCopied('same', imp.id, trx);

      if (held === null || copy.parts.grants === undefined) {
        return buildRefused('UNREADABLE_COPY', 'the copy names no grants');
      }

      const lost = collectLostGrants(held, copy.parts.grants);

      if (lost.length > 0) {
        await parts.grants.dropGrants(trx, [toTagged<ImpID>(imp.id)], lost);
      }

      return null;
    },
    dropGrants: async (trx, id) => {
      const dropped = await parts.grants.dropGrants(trx, [id], null);

      return dropped.map((grant) => grant.secret);
    },
    applyGrants: parts.grants.applyGrants,
  };
}

function toSettledRefusal(refused: Refused): Refused {
  const settled = findSettledRefusal(refused.code, refused.message);

  if (settled === null) {
    throw new RefusalError(refused);
  }

  return settled;
}

// The answers that no wait changes. Any other failure throws, so the move tries again.
const SETTLED_CODES: ReadonlySet<string> = new Set([
  'BAD_REQUEST',
  'CONFLICT',
  'DISK_FULL',
  'NOT_FOUND',
  'PRECONDITION_FAILED',
]);

function findSettledRefusal(code: string, message: string): Refused | null {
  // another claim, or none, on an imp with this ID: it isn't the one that this move brings
  if (code === 'CLAIM_CHANGED' || code === 'CLAIM_ENDED') {
    return buildRefused('CONFLICT', 'the target already has an imp with the same ID');
  }

  return SETTLED_CODES.has(code) ? buildRefused(code, message) : null;
}

async function withSettledRefusal(work: () => Promise<Refused | null>): Promise<Refused | null> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ImpdError) {
      const settled = findSettledRefusal(String(error.code), error.message);

      if (settled !== null) {
        return settled;
      }
    }

    // the disk filled after the check for room
    if (isRoomFailure(error)) {
      return buildRefused('DISK_FULL', 'the target has no room left for the imp');
    }

    throw error;
  }
}
