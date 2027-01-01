import type { PartAccess } from '../api/types';
import type { LoggedDatabase } from '../core/events/open-imp-database';
import { openTableCore } from '../core/tables/open-table-core';
import type { ExtraTablePart } from '../core/tables/open-table-core';
import type { Trx } from '../core/tables/types';
import type { ClaimsSpec } from '../core/write-imp/claim';
import { makeRequireCheck } from '../core/write-imp/make-require-check';
import type { Activity } from '../core/write-imp/read-core-imp';
import { openBrokerTables } from '../features/credential-broker/audit/open-broker-tables';
import { createExposureStore } from '../features/public-exposure/create-exposure-store';
import { readLiveCredential } from '../services/access/auth/read-live-credential';
import { openAccessTables } from '../services/access/open-access-tables';
import { GENERATED_TABLES as IMAGE_TABLES } from '../services/images/generated-tables';
import type { Rows as ImageRows } from '../services/images/generated-tables';
import { openPolicyTables } from '../services/network-policy/storage/open-policy-tables';
import { createTokenSecrets } from '../services/secrets-and-grants/create-token-secrets';
import { openSecretTables } from '../services/secrets-and-grants/storage/open-secret-tables';
import { buildImpdLog } from './build-impd-log';
import { EXISTING_TABLES } from './existing-tables';
import { PART_COLUMNS, TABLE_OWNERS } from './generated-parts/part-columns';
import { TABLES_ONLY_OWNERS } from './tables-only-owners';

interface ImpdTableOptions {
  // the turns and the open uses that a read of an imp shows
  readonly activity: Activity;

  // the label that the HTTPS address of impd itself takes, which no imp may have
  readonly reservedLabel: string | null;
  readonly parts?: 'none' | undefined;
  readonly extraTablePart?: ExtraTablePart | undefined;
  readonly claimOwners?: readonly ClaimsSpec[] | undefined;
}

// Opens the tables that the core and the rights of a caller stand on, before either is made
export async function openImpdTables(db: LoggedDatabase, options: Readonly<ImpdTableOptions>) {
  const core = await openTableCore(db, {
    columns: PART_COLUMNS,
    declaredOwners: TABLE_OWNERS,
    parts: options.parts,
    requiredOwners: TABLES_ONLY_OWNERS,
    extraTablePart: options.extraTablePart,
    reservedLabels: options.reservedLabel === null ? [] : [options.reservedLabel],
    existing: EXISTING_TABLES,
    activity: options.activity,
  });

  for (const owner of options.claimOwners ?? []) {
    core.openClaims(owner);
  }

  const secretTables = openSecretTables(core);
  const imageTables = core.openTables<ImageRows>(IMAGE_TABLES);

  const readCredential: PartAccess['readCredential'] = (trx, principal, nowMs) =>
    readLiveCredential(core.transactions.read(trx), principal, nowMs);

  return {
    ...core,
    db,
    secretTables,
    policyTables: openPolicyTables(core),
    brokerTables: openBrokerTables(core),
    accessTables: openAccessTables({
      ...core,
      listImps: core.imps.listImps,
      log: buildImpdLog('api'),
      ...createTokenSecrets(secretTables),
    }),
    exposures: createExposureStore(core),
    writeImageMetadata: (trx: Trx, row: ImageRows['own']['image_file_metadata']) =>
      imageTables.insert(trx, 'image_file_metadata', row),
    readCredential,
    requireCheck: makeRequireCheck({ transact: core.transact, readImp: core.imps.readImp }),
  };
}
