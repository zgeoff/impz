import { toTagged } from '@zgeoff/std';
import type { createSyncedDiskCapture } from '../core/capture/create-synced-disk-capture';
import type { NewImps } from '../core/create/create-new-imps';
import { toCreateParams } from '../core/create/to-create-params';
import type { CopyParts, Left } from '../core/definition/types';
import type { MatchTurns } from '../core/life/match/types';
import type { Transactions } from '../core/tables/create-transactions';
import type { ImpID, Trx } from '../core/tables/types';
import type { HeldRecord } from '../core/turns/types';
import type { ImpRecord } from '../platform/db/list-imps';
import type { ImpDatabase, ImpQueries } from '../platform/db/open-database';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import { buildImpdLog } from './build-impd-log';
import { buildRestoredInput } from './build-restored-input';
import type { BackupImp, BackupServiceDeps, HeldBackupImp } from './create-parts';
import { readBackupImp } from './read-backup-imp';
import { readRestoredImage } from './read-restored-image';
import { toBackupHostImp } from './to-backup-host-imp';

type BackupImps = BackupServiceDeps['imps'];

type CreateImp = Awaited<ReturnType<BackupImps['prepareImp']>>;

type RestoredFiles = Parameters<CreateImp>[0];

type Refused = Awaited<ReturnType<CreateImp>>['refused'];

type KeptGrants = NonNullable<CopyParts['grants']>;

// What the services keep of an imp. Each `writeCopied` runs in the transaction that writes its row.
interface ImpParts {
  readonly checkpoints: {
    readonly readCopied: (
      path: 'kept',
      db: ImpQueries,
      impID: string,
    ) => Promise<BackupImp['checkpoints']>;
    readonly writeCopied: (
      trx: ImpTransaction,
      impID: string,
      checkpoint: RestoredFiles['checkpoints'][number],
      atMs: number,
    ) => Promise<void>;
  };
  readonly grants: {
    readonly readCopied: (path: 'kept', id: ImpID, trx: Trx) => Promise<KeptGrants | null>;

    // answers what this host refuses
    readonly writeCopied: (
      trx: ImpTransaction,
      impID: string,
      copied: KeptGrants,
    ) => Promise<Refused>;
  };
  readonly policies: {
    readonly readCopied: (
      path: 'kept',
      id: string,
      trx: Trx,
    ) => Promise<BackupImp['parts']['network-policy'] | null>;
  };

  // what the imp has that no backup of it keeps
  readonly readLeft: (path: 'kept', id: ImpID, trx: Trx) => Promise<readonly Left[]>;
}

interface HostImps extends Pick<MatchTurns, 'tryWithImp'> {
  readonly readCpuHost: () => { readonly hostCpus: number };

  // refuses a name that clashes with the API host, before anything is written
  readonly requireFreeName: (
    name: string,
    project: string | null,
    servicePorts: ImpRecord['servicePorts'],
  ) => void;
}

interface BackupImpsDeps extends ImpParts {
  readonly db: ImpDatabase;
  readonly now: () => number;
  readonly transactions: Pick<Transactions, 'read'>;
  readonly imps: HostImps;
  readonly creates: Pick<NewImps, 'requireCreatable' | 'runCreate'>;
  readonly captureDisk: ReturnType<typeof createSyncedDiskCapture>;
}

// What backups does with the imps of this host: it copies those that are here, and makes those that
// a backup brings back.
export function buildBackupImps(deps: BackupImpsDeps): BackupImps {
  const imps = deps.imps;

  return {
    tryWithImp: (id, action) =>
      imps.tryWithImp(id, (held) => {
        const imp = held === undefined ? undefined : toHeldImp(deps, held);

        return action(imp);
      }),

    readHostCpus: () => imps.readCpuHost().hostCpus,

    requireFreeName: (imp) => {
      imps.requireFreeName(imp.name, imp.project, imp.servicePorts);
    },

    prepareImp: async (wanted) => {
      const log = buildImpdLog('backup', wanted.name);

      const restored = buildRestoredInput(wanted, (mode) => {
        log.warn('unknown egress policy {egressPolicy}; imported as none', {
          egressPolicy: JSON.stringify(mode),
        });
      });

      await deps.creates.requireCreatable(restored.input);

      return (files) => createImp(deps, wanted, restored, files);
    },
  };
}

function toHeldImp(deps: BackupImpsDeps, held: HeldRecord): HeldBackupImp {
  return {
    imp: toBackupHostImp(held),

    readSaved: async (trx) => {
      const queries = deps.transactions.read(trx);
      const id = toTagged<ImpID>(held.id);

      return readBackupImp(queries, held, {
        grants: await deps.grants.readCopied('kept', id, trx),
        'network-policy': await deps.policies.readCopied('kept', id, trx),
        checkpoints: await deps.checkpoints.readCopied('kept', queries, held.id),
        left: await deps.readLeft('kept', id, trx),
      });
    },

    capture: (request) =>
      deps.captureDisk(held, {
        id: request.id,
        kind: 'backup',
        disk: 'best-effort',
        holds: [{ holder: request.holder, label: null }],
        principal: 'impd',
        onWarning: request.onWarning,
      }),
  };
}

type WantedImp = Parameters<BackupImps['prepareImp']>[0];

async function createImp(
  deps: BackupImpsDeps,
  wanted: WantedImp,
  restored: ReturnType<typeof buildRestoredInput>,
  files: RestoredFiles,
) {
  const input = restored.input;
  const refused: Refused[number][] = [];

  const writeParts = async (trx: ImpTransaction, created: ImpRecord) => {
    for (const checkpoint of files.checkpoints) {
      await deps.checkpoints.writeCopied(trx, created.id, checkpoint, deps.db.log.now());
    }

    refused.push(...(await deps.grants.writeCopied(trx, created.id, restored.grants)));
  };

  const imp = await deps.creates.runCreate({
    params: toCreateParams({ name: wanted.name, project: input.project, labels: input.labels }),
    principal: null,
    start: 'stopped',
    readInput: async () => {
      // the download can take hours, and the image can be removed or give up its name in them
      const saved = wanted.image.saved;

      const image =
        saved === undefined ? undefined : await readRestoredImage(deps.db, saved, deps.now());

      return {
        ...input,
        ...(image !== undefined && { image }),
        networks: restored.networks,
        makesNetworks: true,
        diskFiles: files.disk,
        onInserted: writeParts,
      };
    },
  });

  return { imp: { id: imp.id, name: imp.name, project: imp.project }, refused };
}
