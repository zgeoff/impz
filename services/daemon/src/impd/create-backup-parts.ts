import type { GuestArch } from '@impz/api';
import invariant from 'tiny-invariant';
import type { HostPart } from '../core/definition/host-part';
import type { Files } from '../core/files/types';
import type { Transactions } from '../core/tables/create-transactions';
import { isRefused } from '../core/tables/refused';
import type { Json } from '../core/tables/types';
import { listImps } from '../platform/db/list-imps';
import type { ImpDatabase, OpenImpDatabase } from '../platform/db/open-database';
import type { TokenStore } from '../services/access/auth/token-store';
import { createAccessHostPart } from '../services/access/create-access-host-part';
import { resolveAccessTables } from '../services/access/storage/resolve-access-tables';
import type { AccessTables } from '../services/access/storage/types';
import { createImagesHostPart } from '../services/images/create-images-host-part';
import { createSecretsHostPart } from '../services/secrets-and-grants/create-secrets-host-part';
import type { SecretTables } from '../services/secrets-and-grants/storage/types';
import { buildDigestTag } from '../vm/storage/build-digest-tag';
import { buildImageStorage } from './build-image-storage';
import { buildImageStore } from './build-image-store';
import { buildImpdLog } from './build-impd-log';
import type { ImpdStorage } from './create-impd-storage';
import type { DatabaseCopy } from './create-parts';
import { openStandaloneSecretTables } from './open-standalone-secret-tables';
import { toBackupHostImp } from './to-backup-host-imp';

interface BackupPartsDeps {
  readonly db: ImpDatabase;
  readonly openDatabase: OpenImpDatabase;
  readonly now: () => number;
  readonly guestArch: GuestArch;
  readonly transactions: Pick<Transactions, 'read'>;
  readonly files: Pick<Files, 'createFiles'>;
  readonly images: ImpdStorage['imagePublishing'];
  readonly secretTables: SecretTables;
  readonly accessTables: AccessTables;
  readonly tokens: Pick<TokenStore, 'createRestored'>;
}

// What the services give a backup of the host. A restore brings the images back first, and then
// `others` in order: a secret comes before the tokens that may name it.
export function createBackupParts(deps: Readonly<BackupPartsDeps>) {
  return {
    hostParts: {
      images: createImagesHostPart({
        store: buildImageStorage(deps.db),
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
  copy: ImpDatabase,
  tokens: BackupPartsDeps['tokens'],
): Promise<Readonly<Record<string, Json>>> {
  const secretTables = await openStandaloneSecretTables(copy);
  const accessTables = await resolveAccessTables(copy);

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
