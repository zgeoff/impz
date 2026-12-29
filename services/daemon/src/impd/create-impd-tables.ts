import { publicParts } from '@impz/api';
import { collectImpFieldPresenters } from '../api/collect-imp-field-presenters';
import type { StopPart } from '../core/life/stop/types';
import { openTableCore } from '../core/tables/open-table-core';
import type { CoreTable } from '../core/tables/tables';
import type { ClaimsSpec } from '../core/write-imp/claim';
import type { DB } from '../platform/db/db';
import type { ImpDatabase } from '../platform/db/open-database';
import type { CommandDrivers, HttpsAssembly, PartTurns, TunnelImps } from './create-parts';
import { createParts } from './create-parts';
import { PART_COLUMNS, TABLE_OWNERS } from './generated-parts/part-columns';

type ExistingTable = Exclude<Exclude<keyof DB, CoreTable>, keyof typeof PART_COLUMNS>;

const EXISTING: Partial<Record<ExistingTable, true>> = {
  account: true,
  artifact_holders: true,
  artifact_tags: true,
  artifacts: true,
  broker_audit: true,
  broker_sessions: true,
  checkpoints: true,
  grants: true,
  image_aliases: true,
  image_removals: true,
  images: true,
  imp_legacy_vms: true,
  move_handovers: true,
  move_lineage: true,
  move_send_outcomes: true,
  move_send_reads: true,
  move_send_tickets: true,
  move_sends: true,
  move_tickets: true,
  network_members: true,
  networks: true,
  oauthAccessToken: true,
  oauthClient: true,
  oauthClientAssertion: true,
  oauthClientResource: true,
  oauthConsent: true,
  oauthRefreshToken: true,
  oauthResource: true,
  peer_nonces: true,
  secret_file_removals: true,
  secrets: true,
  session: true,
  set_indexes: true,
  trusted_issuers: true,
  user: true,
  verification: true,
};

export interface Counters extends PartTurns {
  readonly countTurnQueue: (id: string) => number;
  readonly tracker: {
    readonly count: (id: string, kind: 'exec' | 'proxy' | 'ssh' | 'tunnel') => number;
  };
}

interface AssemblyOptions {
  readonly parts: 'none' | undefined;
  readonly stopParts?: readonly StopPart[];
  readonly stopping: AbortSignal;
  readonly checkList: () => void;
  readonly commands?: CommandDrivers;
  readonly tunnelImps?: TunnelImps;
  readonly claimOwners?: readonly ClaimsSpec[] | undefined;
  readonly https?: HttpsAssembly;
}

export async function createImpdTables(
  db: ImpDatabase,
  imps: Counters,
  reserved: string | null,
  options?: AssemblyOptions,
) {
  const reservedLabels = reserved === null ? [] : [reserved];

  const tableCore = await openTableCore(db, {
    columns: PART_COLUMNS,
    declaredOwners: TABLE_OWNERS,
    parts: options?.parts,
    requiredOwners: new Set(['access', 'images']),
    reservedLabels,
    existing: [
      ...Object.keys(EXISTING),
      'upgrade_markers',
      'oauth_passkeys',
      'oauth_enrollment_tokens',
    ],
    activity: {
      isBusy: (id) => imps.countTurnQueue(id) > 0,
      uses: (id) => ({
        exec: imps.tracker.count(id, 'exec'),
        proxy: imps.tracker.count(id, 'proxy'),
        ssh: imps.tracker.count(id, 'ssh'),
        tunnel: imps.tracker.count(id, 'tunnel'),
      }),
    },
  });

  for (const owner of options?.claimOwners ?? []) {
    tableCore.openClaims(owner);
  }

  const registered = createParts(
    {
      ...tableCore,
      programRuntime: {
        openGuest: requireGuestRuntime,
        withImp: requireGuestRuntime,
        dial: requireGuestRuntime,
        findPaths: requireGuestRuntime,
      },
      sendToAgent: requireGuestRuntime,
      ...options?.commands,
      tunnelImps: options?.tunnelImps ?? {
        readImpRecord: requireGuestRuntime,
        readImp: requireGuestRuntime,
        openDial: requireGuestRuntime,
        openListener: requireGuestRuntime,
        openAccept: requireGuestRuntime,
      },
      db,
      turns: imps,
      stopping: options?.stopping ?? new AbortController().signal,
      checkList: options?.checkList ?? (() => {}),
    },
    options?.parts,
    options?.https,
  );

  return {
    tableCore: { ...tableCore, writeImageMetadata: registered.writeImageMetadata },
    access: registered.access,
    activity: registered.activity,
    wakeProxy: registered.wakeProxy,
    https: registered.https,
    forImps: {
      impParts: {
        stop: [...registered.earlyParts, ...(options?.stopParts ?? [])],
        fieldPresenters: collectImpFieldPresenters(publicParts, registered.earlyParts),
      },
      wirePrograms: registered.wirePrograms,
      formatHttpsUrl: registered.https?.formatUrl ?? (() => null),
      inners: {
        forget: registered.activity?.forget ?? (() => {}),
      },
    },
    audit: registered.audit,
    revocations: registered.revocations,
    earlyParts: registered.earlyParts,
    createRuntimeParts: (...args: Parameters<typeof registered.createRuntimeParts>) => {
      const parts = registered.createRuntimeParts(...args);

      return {
        parts,
        apiParts: {
          parts,
          selection: options?.parts === 'none' ? ('inner' as const) : ('all' as const),
          readViewImps: tableCore.readViewImps,
          readCredential: tableCore.readCredential,
        },
      };
    },
  };
}

function requireGuestRuntime(): never {
  throw new Error('Table-only assembly does not supply a guest driver');
}
