import type { GuestArch } from '@impz/api';
import invariant from 'tiny-invariant';
import type { HostPart } from '../core/definition/host-part';
import type { LoggedDatabase, OpenLoggedDatabase } from '../core/events/open-imp-database';
import type { Files } from '../core/files/types';
import type { Transactions } from '../core/tables/create-transactions';
import { isRefused } from '../core/tables/refused';
import type { Json } from '../core/tables/types';
import { listImps } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import {
  readDatabaseBytes,
  removePartialCopy,
  writeScrubbedCopy,
} from '../platform/db/write-database-copy';
import type { TokenStore } from '../services/access/auth/token-store';
import { createAccessHostPart } from '../services/access/create-access-host-part';
import type { AccessTables } from '../services/access/storage/types';
import { createImagesHostPart } from '../services/images/create-images-host-part';
import { createSecretsHostPart } from '../services/secrets-and-grants/create-secrets-host-part';
import type { SecretTables } from '../services/secrets-and-grants/storage/types';
import { buildDigestTag } from '../vm/storage/build-digest-tag';
import { buildBackupStore } from './build-backup-store';
import { buildImageStorage } from './build-image-storage';
import { buildImageStore } from './build-image-store';
import { buildImpdLog } from './build-impd-log';
import type { DatabaseCopy } from './create-parts';
import { openStandaloneAccessTables } from './open-standalone-access-tables';
import { openStandaloneSecretTables } from './open-standalone-secret-tables';
import { PRIVATE_TABLES } from './private-tables';
import { readRestoredImage } from './read-restored-image';
import { toBackupHostImp } from './to-backup-host-imp';
import type { ImpdImages } from './types';

type RestoredImage = Parameters<typeof readRestoredImage>[1];

interface BackupPartsDeps {
  readonly db: ImpDatabase;
  readonly openDatabase: OpenLoggedDatabase;
  readonly now: () => number;
  readonly guestArch: GuestArch;
  readonly transactions: Pick<Transactions, 'read' | 'write'>;
  readonly files: Pick<Files, 'createFiles'>;
  readonly images: ImpdImages['imagePublishing'];
  readonly secretTables: SecretTables;
  readonly accessTables: AccessTables;
  readonly tokens: Pick<TokenStore, 'createRestored'>;
}

// What a backup reads and writes of the host, besides its imps
export function createBackupParts(deps: Readonly<BackupPartsDeps>) {
  const db = deps.db;

  return {
    store: buildBackupStore({ db, transactions: deps.transactions }),
    database: {
      readBytes: () => readDatabaseBytes(db),
      writeCopy: (path: string) =>
        writeScrubbedCopy(db, path, { now: deps.now, privateTables: PRIVATE_TABLES }),
      removePartialCopy,
    },
    readImage: (image: RestoredImage) => readRestoredImage(db, image, deps.now()),

    // A restore brings the images back first, and then `others` in order: a secret comes before the
    // tokens that may name it.
    hostParts: {
      images: createImagesHostPart({
        store: buildImageStorage(db),
        openStore: (trx) => buildImageStore(deps.transactions.read(trx)),
        files: deps.files,
        images: deps.images,
        buildDigestTag,
        guestArch: deps.guestArch,
        log: buildImpdLog('image'),
      }),
      others: [
        createSecretsHostPart(deps.secretTables),
        createAccessHostPart(deps.accessTables, deps.tokens),
      ],
    },

    // A backup of version 1 keeps its secrets and tokens only in its copy of the database.
    openCopy: async (path: string): Promise<DatabaseCopy> => {
      const copy = await deps.openDatabase(path, deps.now);

      return {
        listImps: async () => {
          const imps = await listImps(copy);

          return imps.map((imp) => toBackupHostImp(imp));
        },
        readParts: () => readCopiedParts(copy, deps.tokens),
        close: () => copy.destroy(),
      };
    },
  };
}

async function readCopiedParts(
  copy: LoggedDatabase,
  tokens: BackupPartsDeps['tokens'],
): Promise<Readonly<Record<string, Json>>> {
  const secretTables = await openStandaloneSecretTables(copy);
  const accessTables = await openStandaloneAccessTables(copy);

  const secrets = createSecretsHostPart(secretTables);
  const access = createAccessHostPart(accessTables, tokens);

  return {
    [secrets.name]: await readPartValue(secretTables, secrets),
    [access.name]: await readPartValue(accessTables, access),
  };
}

async function readPartValue(
  storage: Pick<AccessTables | SecretTables, 'transact'>,
  part: HostPart,
): Promise<Json> {
  const read = await storage.transact((trx) => part.read(trx));

  invariant(!isRefused(read));

  return read.value;
}
