import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { createPausedCapture } from '../core/capture/create-paused-capture';
import type { createSyncedDiskCapture } from '../core/capture/create-synced-disk-capture';
import { ImpClaimError } from '../core/claims/imp-claim-error';
import { toCreateParams } from '../core/create/to-create-params';
import type { CheckCreate, RunCreateRequest } from '../core/create/types';
import { exportTwin } from '../core/definition/export-twin';
import type { Left } from '../core/definition/types';
import { buildRefused, isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import type { ImpID, Trx } from '../core/tables/types';
import type { HeldRecord } from '../core/turns/types';
import type { CheckedTarget } from '../core/write-imp/ask';
import { readHostGuestArch } from '../platform/arch/read-host-guest-arch';
import { readImpById } from '../platform/db/list-imps';
import type { ImpRecord } from '../platform/db/list-imps';
import type { ImpDatabase, ImpQueries } from '../platform/db/open-database';
import type { ServicePorts } from '../platform/db/service-ports-schema';
import { withImpSavepoint } from '../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import { isImpdError } from '../platform/errors/impd-error';
import { requireLiveCredential } from '../services/access/auth/require-live-credential';
import { canGiveSecret } from '../services/access/principal/can-give-secret';
import { toImpOwner } from '../services/access/principal/to-imp-owner';
import { requireCreateAccess } from '../services/access/require-create-access';
import { readImageArtifact } from '../services/images/storage/create-image';
import type { PolicyStore } from '../services/network-policy/types';
import type { StorageBackend } from '../vm/storage/storage-backend';
import type { CheckpointCore } from './build-checkpoint-deps';
import { buildForkInput } from './build-fork-input';
import type { createGrantCopies } from './create-grant-copies';
import type { ForkDeps } from './create-parts';
import { makeSourceReader } from './make-source-reader';

type AskedFork = Parameters<ForkDeps['requireCreatable']>[0];

type ForkInput = ReturnType<typeof buildForkInput> & {
  readonly checkCreate: CheckCreate;
};

type FilledFork = Parameters<ForkDeps['createImp']>[0]['input'];

type FoundCheckpoint = Awaited<ReturnType<ForkDeps['readCheckpoint']>>;

interface ForkCreateInput extends ForkInput, Pick<FilledFork, 'diskFiles' | 'memoryFiles'> {
  readonly checkCopySource: (trx: ImpTransaction) => Promise<void>;
  readonly onInserted: (trx: ImpTransaction, fork: ImpRecord) => Promise<void>;
}

export interface ForkHost {
  readonly db: ImpDatabase;
  readonly now: () => number;
  readonly begin: ForkDeps['begin'];
  readonly runApart: ForkDeps['runApart'];

  // tells the call that the create of its fork is stored
  readonly noteStored: (operationID: string) => void;
  readonly policies: Pick<PolicyStore, 'readCopied'>;
  readonly exposures: {
    readonly readLeft: (path: 'twin', id: ImpID, trx?: Trx) => Promise<readonly Left[]>;
  };
  readonly files: ForkDeps['files'];
  readonly hold: ForkDeps['hold'];
  readonly withImp: <T>(
    target: CheckedTarget,
    work: (held: HeldRecord) => Promise<T>,
  ) => Promise<T>;

  // Refuses while an address of a service changes, and keeps each as it is while the hold is open
  readonly holdServicePorts: ((id: string, hold: DisposableStack) => Promise<ServicePorts>) | null;
  readonly captureDisk: ReturnType<typeof createSyncedDiskCapture>;
  readonly capturePaused: ReturnType<typeof createPausedCapture>;
  readonly readCheckpoint: (
    queries: ImpQueries,
    impID: string,
    ref: string,
  ) => Promise<FoundCheckpoint>;
  readonly requireCreatable: (input: ForkInput) => Promise<void>;
  readonly runCreate: (request: RunCreateRequest<ForkCreateInput>) => Promise<ImpRecord>;
  readonly grants: Pick<ReturnType<typeof createGrantCopies>, 'copyForkGrants'>;
  readonly storage: Pick<StorageBackend, 'readPartState'>;
}

export function buildForkDeps(
  hasMemoryForks: boolean,
  core: CheckpointCore,
  host: ForkHost,
): ForkDeps {
  const toCheckedInput = (asked: AskedFork): ForkInput => {
    const fork = buildForkInput(asked);

    return {
      ...fork,
      checkCreate: async (queries: ImpQueries) => {
        const live = await requireLiveCredential(queries, asked.caller, host.now());

        await requireCreateAccess(makeSourceReader(queries), {
          input: { name: fork.name, project: fork.project, labels: fork.labels },
          image: null,
          live,
        });
      },
    };
  };

  const createImp: ForkDeps['createImp'] = async (request) => {
    const answer: { refused?: Refused; left?: readonly Left[] } = {};
    const asked = request.input;
    const principal = asked.caller;
    const source = request.source;

    const input: ForkCreateInput = {
      ...toCheckedInput(asked),
      diskFiles: asked.diskFiles,
      ...(asked.memoryFiles !== undefined && { memoryFiles: asked.memoryFiles }),
      checkCopySource: async (connection) => {
        const refused = await joinCheck(core, connection, request.checkSource);

        if (refused !== null) {
          answer.refused = refused;
          throw new ImpClaimError(refused);
        }
      },
      onInserted: async (trx, fork) => {
        // the caller's rights may have shrunk since the call began
        const live = await requireLiveCredential(trx, principal, host.now());

        answer.left = await host.grants.copyForkGrants(trx, source, fork, (secret) =>
          canGiveSecret(live.principal, secret),
        );

        request.recordFork({ id: fork.id, name: fork.name, project: fork.project });
      },
    };

    try {
      const fork = await host.runCreate({
        params: toCreateParams(request.asked),
        principal: principal.id,
        readInput: () => Promise.resolve(input),
        onStored: host.noteStored,
      });

      invariant(answer.left, 'the transaction that makes a fork copies its grants');

      return { id: toTagged<ImpID>(fork.id), left: answer.left };
    } catch (error) {
      if (answer.refused !== undefined) {
        return answer.refused;
      }

      if (isImpdError(error, 'CANCELLED')) {
        return buildRefused(error.code, error.message);
      }

      throw error;
    }
  };

  return {
    begin: host.begin,
    runApart: host.runApart,
    withSource: (call, work) => {
      const source = { kind: 'resolved' as const, imp: call.imp, reference: call.reference };

      return host.withImp({ ...source, by: call.by }, async (held) => {
        using portsHold = new DisposableStack();

        return await work({
          state: held.state,
          exportCopy: async () => {
            const servicePorts =
              host.holdServicePorts === null
                ? held.servicePorts
                : await host.holdServicePorts(held.id, portsHold);

            const policy = await host.policies.readCopied('twin', held.id);
            const left = await host.exposures.readLeft('twin', toTagged<ImpID>(held.id));

            return readCopy(host.db, { ...held, servicePorts }, policy, left);
          },
          capture: async (request) => {
            const files = {
              id: request.id,
              kind: 'template' as const,
              isHidden: true,
              holds: [{ holder: request.hold.holder, label: null }],
              principal: 'impd',
            };

            const diskFiles = { id: request.id, diskBytes: held.diskBytes };

            if (!request.hasMemory) {
              await host.captureDisk(held, files);

              return { diskFiles };
            }

            const saved = await host.capturePaused(held, { ...files, trigger: 'memory fork' });

            return { diskFiles, memoryFiles: { id: saved.memoryID, link: saved.link } };
          },
        });
      });
    },
    readSource: (call) =>
      core.transact(async (trx) => {
        const checked = await core.imps.writeImp(trx, { id: call.impID, by: call.by }, {});

        if (isRefused(checked)) {
          return checked;
        }

        const queries = core.readLegacyQueries(trx);

        const imp = await readImpById(queries, call.impID);

        invariant(imp, `Imp ${call.impID} went inside the transaction that checked it.`);

        const policy = await host.policies.readCopied('twin', imp.id, trx);
        const left = await host.exposures.readLeft('twin', call.impID, trx);

        return readCopy(queries, imp, policy, left);
      }),
    readImp: core.imps.readImp,
    writeImp: core.imps.writeImp,
    transact: core.transact,
    toOwner: toImpOwner,
    readCheckpoint: (impID, ref, trx) => {
      const queries = trx === undefined ? host.db : core.readLegacyQueries(trx);

      return host.readCheckpoint(queries, impID, ref);
    },
    readDiskState: (storageKey) => host.storage.readPartState(storageKey, 'disk'),
    files: host.files,
    hold: host.hold,
    requireCreatable: (input) => host.requireCreatable(toCheckedInput(input)),
    createImp,
    hasMemoryForks,
  };
}

// Runs the check inside the transaction of the create. A refusal rolls that transaction back.
function joinCheck(
  core: Pick<CheckpointCore, 'transact'>,
  connection: ImpTransaction,
  check: (trx: Trx) => Promise<Refused | null>,
): Promise<Refused | null> {
  return withImpSavepoint(connection, (joined) => core.transact(check, joined));
}

async function readCopy(
  queries: ImpQueries,
  imp: ImpRecord,
  policy: Awaited<ReturnType<PolicyStore['readCopied']>>,
  left: readonly Left[],
) {
  invariant(policy, 'a fork takes the policy of its source along');

  const artifactID = imp.imageArtifactId;
  const image = artifactID === null ? undefined : await readImageArtifact(queries, artifactID);

  return {
    copy: exportTwin(imp, policy, left),
    image: { artifactID, arch: image?.arch ?? readHostGuestArch() },
  };
}
