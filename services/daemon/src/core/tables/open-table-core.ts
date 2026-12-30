import invariant from 'tiny-invariant';
import type { ImpDatabase } from '../../platform/db/open-database';
import { ClaimViewSchema, toClaimKey } from '../../platform/db/to-imp-claim';
import type { ImpClaimColumns } from '../../platform/db/to-imp-claim';
import type { ClaimToken, LiveCredential, RequireLiveCredential } from '../../platform/db/types';
import { buildClaimToken } from '../claims/build-claim-token';
import { createClaims } from '../claims/create-claims';
import { recoverClaims } from '../claims/recover-claims';
import { createEvents } from '../events/create-events';
import { createFiles } from '../files/create-files';
import { createOpenHolds } from '../files/create-open-holds';
import { createImpFollowers } from '../state/create-imp-followers';
import type { FollowImpRows } from '../state/types';
import type { Claim } from '../write-imp/claim';
import { createImpRightsWriter } from '../write-imp/create-imp-rights-writer';
import { createImpWriter } from '../write-imp/create-imp-writer';
import { listCoreImps, readCoreImp, readCoreImps } from '../write-imp/read-core-imp';
import type { Activity } from '../write-imp/read-core-imp';
import { createOpenTables } from './create-open-tables';
import { createTransactions } from './create-transactions';
import { openTableCatalog } from './open-table-catalog';
import type { ColumnMaps, DeclaredOwners } from './open-table-catalog';
import type { TableMaps } from './table-rows';
import type { OpenTables, TableRows } from './tables';
import type { ImpID, Trx } from './types';

export interface ExtraTablePart {
  readonly feature: string;
  readonly tables: Readonly<
    Record<
      string,
      { readonly columns: ColumnMaps[string]; readonly rule: DeclaredOwners[string]['rule'] }
    >
  >;
  readonly open: (openTables: OpenTables) => void;
}

interface TableCoreOptions<Columns extends ColumnMaps> {
  readonly requireLiveCredential: RequireLiveCredential;
  readonly reservedLabels: readonly string[];
  readonly columns: Columns;
  readonly existing: readonly string[];
  readonly declaredOwners?: DeclaredOwners;
  readonly parts?: 'none' | undefined;
  readonly requiredOwners?: ReadonlySet<string>;
  readonly activity: Activity;
  readonly followImpRows?: FollowImpRows | undefined;
  readonly extraTablePart?: ExtraTablePart | undefined;
}

export async function openTableCore<const Columns extends ColumnMaps & TableMaps<Columns>>(
  db: ImpDatabase,
  options: TableCoreOptions<Columns>,
) {
  const extra = options.extraTablePart;
  const tables = Object.entries(extra?.tables ?? {});

  for (const [name] of tables) {
    invariant(!Object.hasOwn(options.columns, name), `Table already declared: ${name}`);
  }

  const columns = {
    ...options.columns,
    ...Object.fromEntries(tables.map(([name, table]) => [name, table.columns])),
  };

  const catalogOptions =
    extra === undefined
      ? options
      : {
          ...options,
          declaredOwners: {
            ...options.declaredOwners,
            ...Object.fromEntries(
              tables.map(([name, table]) => [name, { feature: extra.feature, rule: table.rule }]),
            ),
          },
          requiredOwners: new Set([...(options.requiredOwners ?? []), extra.feature]),
        };

  const catalog = await openTableCatalog(db, columns, options.existing, catalogOptions);

  const transactions = createTransactions(db);
  const claims = createClaims();
  const stream = createEvents(transactions, options.activity);
  const open = createOpenTables(catalog, transactions);

  extra?.open(open);
  const openTables: OpenTables<TableRows<Columns>> = open;

  const { writeServicePorts, ...writer } = createImpWriter(
    transactions,
    options.activity,
    new Set(options.reservedLabels),
    {
      record: stream.record,
      requireToken: claims.requireToken,
    },
  );

  return {
    openClaims: claims.openClaims,
    encodeClaim: (claim: Claim): ImpClaimColumns => {
      const owner = claims.requireToken(claim.token);
      const view = ClaimViewSchema.parse(claim);

      return {
        claim_feature: owner.feature,
        claim_key: owner.key,
        claim_owner_may: view.ownerMay,
        claim_hidden: Number(view.isHidden),
        claim_refusal: JSON.stringify(view.refusal),
      };
    },

    // for the core's own work on a claimed imp, which goes on after a restart
    readClaimToken: (imp: Readonly<{ claim?: object | undefined }>): ClaimToken | undefined => {
      const owner = toClaimKey(imp.claim);

      return owner === null ? undefined : buildClaimToken(owner.feature, owner.key);
    },
    recoverClaims: (recovery: Parameters<typeof recoverClaims>[3]) =>
      recoverClaims(db, options.activity, claims, recovery),
    readViewImps: (ids: readonly string[]) =>
      readCoreImps(transactions.read(), ids, options.activity),
    imps: {
      listImps: (which: 'shown' | 'all') =>
        listCoreImps(transactions.read(), which, options.activity),
      followImps: createImpFollowers(db, options.activity, options.followImpRows),
      readImp: async (id: ImpID, trx: Trx) => {
        const current = await readCoreImp(transactions.read(trx), id, options.activity);

        return current?.imp ?? null;
      },
      ...writer,
    },
    readCredential: (trx: Trx, principal: LiveCredential['principal'], nowMs: number) =>
      options.requireLiveCredential(transactions.read(trx), principal, nowMs),
    openTables,
    files: createFiles(transactions),
    openHolds: createOpenHolds(),
    requireOwners: (registered: ReadonlySet<string>) => {
      const owners = extra === undefined ? registered : new Set([...registered, extra.feature]);

      catalog.requireOwners(owners);
    },
    readLegacyQueries: (trx: Trx) => transactions.read(trx),
    writeImpRights: createImpRightsWriter(transactions, writer, options.requireLiveCredential),
    writeServicePorts,
    transact: transactions.transact,
    transactions,
    events: stream.events,
    appendChange: stream.appendChange,
  };
}
