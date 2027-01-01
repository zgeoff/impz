import { toCreateParams } from '../core/create/to-create-params';
import type { CopyParts, Left } from '../core/definition/types';
import type { Imps } from '../core/life/create-imps';
import type { Transactions } from '../core/tables/create-transactions';
import type { ImpID, Trx } from '../core/tables/types';
import type { HeldImp } from '../core/turns/types';
import type { Captures } from '../core/types';
import type { StoredImp } from '../core/write-imp/stored-imp';
import type { ImpDatabase, ImpQueries, ImpTransaction } from '../platform/db/open-database';
import { buildImpdLog } from './build-impd-log';
import { buildRestoredInput } from './build-restored-input';
import type { BackupImp, BackupServiceDeps, HeldBackupImp } from './create-parts';
import { readBackupImp } from './read-backup-imp';
import { readRestoredImage } from './read-restored-image';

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

interface HostImps extends Pick<Imps, 'tryWithImp'> {
  readonly readCpuHost: () => { readonly hostCpus: number };

  // refuses a name that clashes with the API host, before anything is written
  readonly requireFreeName: (
    name: string,
    project: string | null,
    servicePorts: StoredImp['servicePorts'],
  ) => void;
}

interface BackupImpsDeps extends ImpParts {
  readonly db: ImpDatabase;
  readonly now: () => number;
  readonly transactions: Pick<Transactions, 'read'>;
  readonly imps: HostImps;
  readonly creates: Pick<Imps['creates'], 'requireCreatable' | 'runCreate'>;
  readonly captureDisk: Captures['captureDisk'];
}

// What backups does with the imps of this host: it copies those that are here, and makes those that
// a backup brings back.
export function buildBackupImps(deps: BackupImpsDeps): BackupImps {
  const imps = deps.imps;

  return {
    tryWithImp: (id, action) =>
      imps.tryWithImp(id, (held) => {
        const imp = held === undefined ? undefined : toHeldBackupImp(deps, held);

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

function toHeldBackupImp(deps: BackupImpsDeps, held: HeldImp): HeldBackupImp {
  const id = held.id;

  return {
    imp: held,

    readSaved: async (trx) => {
      const queries = deps.transactions.read(trx);

      return readBackupImp(queries, held, {
        grants: await deps.grants.readCopied('kept', id, trx),
        'network-policy': await deps.policies.readCopied('kept', id, trx),
        checkpoints: await deps.checkpoints.readCopied('kept', queries, id),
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

  const writeParts = async (trx: ImpTransaction, created: StoredImp) => {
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
