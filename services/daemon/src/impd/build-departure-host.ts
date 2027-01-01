import { formatImpRef } from '@impz/api';
import invariant from 'tiny-invariant';
import type { createSyncedDiskCapture } from '../core/capture/create-synced-disk-capture';
import { exportImp } from '../core/definition/export-imp';
import { parseCopy } from '../core/definition/parse-copy';
import { toImpDefinition } from '../core/definition/to-imp-definition';
import { isArtifactHolder } from '../core/files/artifacts/is-artifact-holder';
import type { ArtifactHolder } from '../core/files/artifacts/types';
import { withRefusal } from '../core/fits/with-refusal';
import type { SleepMemoryRecord } from '../core/life/saved-memory/types';
import { StopRefusalError } from '../core/life/stop/stop-refusal-error';
import type { MoveOmission } from '../core/life/stop/types';
import { listColdBoots } from '../core/state/list-cold-boots';
import { buildRefused, isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import type { ImpID, Trx } from '../core/tables/types';
import type { HeldRecord } from '../core/turns/types';
import type { Check, CheckedTarget } from '../core/write-imp/ask';
import { appendImpEvent } from '../platform/db/append-imp-event';
import { readImpById } from '../platform/db/list-imps';
import type { ImpDatabase, ImpQueries } from '../platform/db/open-database';
import type { ClaimToken } from '../platform/db/types';
import { buildNotFoundError } from '../platform/errors/build-not-found-error';
import { ImpdError } from '../platform/errors/impd-error';
import type { PolicyStore } from '../services/network-policy/types';
import type { Grants } from '../services/secrets-and-grants/grants/types';
import { countDataBytes } from '../vm/storage/count-data-bytes';
import { isRoomFailure } from '../vm/storage/is-room-failure';
import type { StorageBackend } from '../vm/storage/storage-backend';
import type { DepartingImp, DepartureHost } from './assemble-moves';
import type { CheckpointCore } from './build-checkpoint-deps';
import type { createDepartingMemory } from './create-departing-memory';
import { makeRemoveClaimedImp } from './make-remove-claimed-imp';

export interface DepartureParts {
  readonly db: ImpDatabase;
  readonly guestArch: string;
  readonly imps: {
    readonly withImp: <T>(
      target: CheckedTarget,
      work: (held: HeldRecord) => Promise<T>,
    ) => Promise<T>;
    readonly haltImp: (
      held: HeldRecord,
      how: 'asked' | 'forced',
      owner: Readonly<{ token: ClaimToken }>,
    ) => Promise<HeldRecord>;
    readonly requireMovable: (id: string) => Promise<void>;
    readonly readMoveOmissions: (id: string) => Promise<readonly MoveOmission[]>;
    readonly destroyImpId: (id: string, token?: ClaimToken) => Promise<void>;
  };

  // no while the imp has something that can't leave this host with it
  readonly mayMove: (id: ImpID, trx: Trx) => Promise<boolean>;
  readonly captureDisk: ReturnType<typeof createSyncedDiskCapture>;
  readonly storage: Pick<StorageBackend, 'resolveImpPaths'>;
  readonly memory: ReturnType<typeof createDepartingMemory>;
  readonly checkpoints: {
    // oldest first
    readonly readCopied: (
      path: 'same',
      queries: ImpQueries,
      impID: string,
    ) => Promise<readonly Readonly<{ id: string; label: string | null }>[]>;
  };
  readonly grants: Pick<Grants, 'readCopied'>;
  readonly policies: Pick<PolicyStore, 'readCopied' | 'readNetworks'>;
  readonly releaseName: (id: string) => Promise<void>;
}

// What the core and the services do for an imp that a move takes away
export function buildDepartureHost(
  core: Pick<CheckpointCore, 'imps' | 'readLegacyQueries' | 'transactions'>,
  parts: DepartureParts,
): DepartureHost {
  const listLeft = async (id: string) => {
    const omitted = await parts.imps.readMoveOmissions(id);
    const networks = await parts.policies.readNetworks(id);

    return [
      ...omitted.map((each) => ({
        what: `${String(each.count)} ${each.what}`,
        why: 'only the host that made them can keep them',
      })),
      ...networks.map((name) => ({
        what: `private network ${name}`,
        why: 'a private network belongs to one host',
      })),
    ];
  };

  const buildDeparting = (turn: HeldRecord, by: Check): DepartingImp => {
    let held = turn;
    let saved: SleepMemoryRecord | null = null;

    return {
      state: turn.state,
      checkMemory: async (target) => {
        const found = await parts.memory.checkMemory(held, target);

        if (isRefused(found)) {
          return found;
        }

        saved = found;

        return null;
      },
      listLeft: () => listLeft(turn.id),
      claim: (trx, claim) =>
        core.imps.claimImp(
          trx,
          held,
          async (checked, imp) => {
            const isMovable = await parts.mayMove(imp.id, checked);

            return isMovable ? by(checked, imp) : refusePublic(imp);
          },
          claim,
        ),
      holdMemory: async (trx, holder) => {
        const memory = saved;

        invariant(memory, 'a move checks the memory before it holds it');

        // An imp may join a network without its turn, so the answer of the first check can be old.
        const onNetwork = await parts.memory.checkNetworks(held, trx);

        if (onNetwork !== null) {
          return onNetwork;
        }

        const answer: { refused: Refused | null } = { refused: null };

        await core.transactions.write(trx, async (active) => {
          active.markMutation();

          answer.refused = await parts.memory.holdMemory(
            active.db,
            memory,
            requireArtifactHolder(holder),
          );
        });

        return answer.refused;
      },
      halt: (how, token) =>
        withDepartureRefusal(async () => {
          try {
            held = await parts.imps.haltImp(held, how, { token });
          } catch (error) {
            // the part that refused reads the details of its own refusal, by this same object
            if (error instanceof StopRefusalError) {
              return error.refusal;
            }

            throw error;
          }

          return null;
        }),
      captureDisk: (id, holder) =>
        withDepartureRefusal(async () => {
          await parts.captureDisk(held, {
            id,
            kind: 'move-disk',
            holds: [{ holder, label: null }],
            principal: 'impd',
            disk: 'best-effort',
            isHidden: true,
          });

          return null;
        }),
    };
  };

  return {
    arch: parts.guestArch,
    writeImp: core.imps.writeImp,
    readDeparture: async (id) => {
      const imp = await readImpById(parts.db, id);

      if (imp === undefined) {
        return refuseGone(id);
      }

      return {
        wanted: { name: imp.name, project: imp.project, servicePorts: imp.servicePorts },
        bytes: await countDataBytes(parts.storage.resolveImpPaths(id).disk),
      };
    },
    withImp: (id, by, work) =>
      withDepartureRefusal(async () => {
        const imp = await readImpById(parts.db, id);

        if (imp === undefined) {
          return refuseGone(id);
        }

        const target = { kind: 'resolved', imp, reference: formatImpRef(imp), by } as const;

        return parts.imps.withImp(target, async (held) => {
          await parts.imps.requireMovable(held.id);

          return work(buildDeparting(held, by));
        });
      }),
    exportImp: async (trx, id, left) => {
      const queries = core.readLegacyQueries(trx);

      const imp = await readImpById(queries, id);

      if (imp === undefined) {
        return refuseGone(id);
      }

      const boots = await listColdBoots(queries, id);
      const checkpoints = await parts.checkpoints.readCopied('same', queries, id);
      const grants = await parts.grants.readCopied('same', id, trx);
      const policy = await parts.policies.readCopied('same', id, trx);

      invariant(grants !== null && policy !== null, 'a move carries the grants and the policy');

      const definition = toImpDefinition(
        imp,
        boots.toReversed().map((boot) => ({
          bootID: boot.bootId,
          cause: boot.cause,
          atMs: Date.parse(boot.at),
        })),
      );

      return exportImp(
        'same',
        definition,
        {
          checkpoints: {
            list: checkpoints.map((checkpoint) => ({
              files: checkpoint.id,
              label: checkpoint.label,
            })),
            pins: 0,
          },
          grants,
          'network-policy': policy,
        },
        left,
      );
    },
    parseWanted: (json) => {
      const copy = parseCopy('same', { json });

      if (isRefused(copy)) {
        return copy;
      }

      const wanted = copy.definition;

      return { name: wanted.name, project: wanted.project, servicePorts: wanted.servicePorts };
    },
    readMemory: (holder) => parts.memory.readMemory(requireArtifactHolder(holder)),
    removeImp: makeRemoveClaimedImp(parts.imps),
    beforeHandover: parts.releaseName,
    appendEvent: (trx, id, event) =>
      core.transactions.write(trx, async (active) => {
        const imp = await readImpById(active.db, id);

        invariant(imp, `the imp ${id} is here while its move begins or ends`);

        active.markMutation();

        await appendImpEvent(active.db, { ev: event, name: imp.name, impId: id, imp }, active.atMs);
      }),
  };
}

function refusePublic(imp: Parameters<typeof formatImpRef>[0]): Refused {
  const name = formatImpRef(imp);

  return buildRefused(
    'PRECONDITION_FAILED',
    `${name} is public: run impz unexpose ${name} first, and impz expose on the target after the move`,
  );
}

function requireArtifactHolder(holder: string): ArtifactHolder {
  invariant(isArtifactHolder(holder), `${holder} holds the files of a move`);

  return holder;
}

function withDepartureRefusal<T>(work: () => Promise<T | Refused>): Promise<T | Refused> {
  return withRefusal(work, toRoomError);
}

function toRoomError(error: unknown): unknown {
  return isRoomFailure(error)
    ? new ImpdError('DISK_FULL', { message: 'this host has no room for a copy of the disk' })
    : error;
}

function refuseGone(id: string): Refused {
  const error = buildNotFoundError('imp', id);

  return buildRefused('NOT_FOUND', error.message, { kind: 'imp', name: id });
}
