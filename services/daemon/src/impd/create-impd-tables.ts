import { publicParts } from '@impz/api';
import { toTagged } from '@zgeoff/std';
import { collectImpFieldPresenters } from '../api/collect-imp-field-presenters';
import type { PartAccess } from '../api/types';
import type { StartPart } from '../core/life/hooks/types';
import type { StopPart } from '../core/life/stop/types';
import type { FollowImpRows } from '../core/state/types';
import { openTableCore } from '../core/tables/open-table-core';
import type { ExtraTablePart } from '../core/tables/open-table-core';
import type { ImpID } from '../core/tables/types';
import type { ClaimsSpec } from '../core/write-imp/claim';
import { makeRequireCheck } from '../core/write-imp/make-require-check';
import { createExposureStore } from '../features/public-exposure/create-exposure-store';
import type { ImpRecord } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import { requireLiveCredential } from '../services/access/auth/require-live-credential';
import { createMoveClaims } from './create-move-claims';
import { createMoveFileHolds } from './create-move-file-holds';
import { createParts } from './create-parts';
import type { SessionsAssembly } from './create-sessions-link';
import { EXISTING_TABLES } from './existing-tables';
import { PART_COLUMNS, TABLE_OWNERS } from './generated-parts/part-columns';
import { TABLES_ONLY_OWNERS } from './tables-only-owners';
import type {
  CommandDrivers,
  GuestServiceDrivers,
  HttpsAssembly,
  IdleSleepAssembly,
  MovesAssembly,
  PartTurns,
  TailnetNamesAssembly,
  TelemetryAssembly,
  WakeProxyAssembly,
  WatchdogAssembly,
} from './types';

export interface Counters extends PartTurns {
  readonly countTurnQueue: (id: string) => number;
  readonly tracker: {
    readonly count: (id: string, kind: 'exec' | 'proxy' | 'ssh' | 'tunnel') => number;
  };
}

interface AssemblyOptions {
  readonly parts: 'none' | undefined;
  readonly stopParts?: readonly StopPart[];
  readonly startParts?: readonly StartPart[];
  readonly extraTablePart?: ExtraTablePart | undefined;
  readonly stopping: AbortSignal;
  readonly checkList: () => void;
  readonly flushSpans?: (() => Promise<void>) | null;
  readonly followImpRows?: FollowImpRows;
  readonly commands?: CommandDrivers;
  readonly guestServices?: GuestServiceDrivers;
  readonly claimOwners?: readonly ClaimsSpec[] | undefined;
  readonly https?: HttpsAssembly;
  readonly wakeProxy?: WakeProxyAssembly;
  readonly idleSleep?: IdleSleepAssembly;
  readonly watchdog?: WatchdogAssembly;
  readonly telemetry?: TelemetryAssembly;
  readonly tailnetNames?: TailnetNamesAssembly;
  readonly moves?: MovesAssembly;
  readonly sessions?: SessionsAssembly;
  readonly uploadFolder?: string;
  readonly dataDir?: string;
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
    requiredOwners: TABLES_ONLY_OWNERS,
    extraTablePart: options?.extraTablePart,
    reservedLabels,
    existing: EXISTING_TABLES,
    followImpRows: options?.followImpRows,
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

  const { openGuest, ...proxyDeps } = options?.wakeProxy ?? {
    settings: { mainPort: 0, shownPort: 0, apiPort: 0, portOfSlot: requireGuestRuntime },
    peers: { register: requireGuestRuntime, take: requireGuestRuntime },
    openGuest: requireGuestRuntime,
  };

  const exposures = createExposureStore(tableCore);

  const readCredential: PartAccess['readCredential'] = (trx, principal, nowMs) =>
    requireLiveCredential(tableCore.transactions.read(trx), principal, nowMs);

  const registered = createParts(
    {
      ...tableCore,
      readCredential,
      exposures,
      programRuntime: {
        openGuest: requireGuestRuntime,
        withImp: requireGuestRuntime,
        dial: requireGuestRuntime,
        findPaths: requireGuestRuntime,
      },
      ...options?.commands,
      guestServices: options?.guestServices ?? {
        runtime: {
          openGuest: requireGuestRuntime,
          dial: requireGuestRuntime,
          findPaths: requireGuestRuntime,
        },
        readLegacyServices: requireGuestRuntime,
        clock: { now: db.log.now, schedule: requireGuestRuntime },
      },
      wakeProxy: {
        ...proxyDeps,
        imps: {
          ...tableCore.imps,
          readImp: async (id) => {
            const [imp] = await tableCore.readViewImps([id]);

            return imp ?? null;
          },
          openGuest,
        },
      },
      idleSleep: options?.idleSleep,
      watchdog: options?.watchdog,
      telemetry: options?.telemetry ?? {
        readRam: requireGuestRuntime,
        readDiskUse: requireGuestRuntime,
        readUsage: requireGuestRuntime,
      },
      tailnetNames: options?.tailnetNames,
      moves: options?.moves ?? {
        readSelf: requireGuestRuntime,
        testCidr: null,
        clock: { now: db.log.now, sleep: requireGuestRuntime },
      },
      uploadFolder: options?.uploadFolder,
      dataDir: options?.dataDir,
      db,
      turns: imps,
      stopping: options?.stopping ?? new AbortController().signal,
      checkList: options?.checkList ?? (() => {}),
      flushSpans: options?.flushSpans ?? null,
    },
    options?.parts,
    options?.https,
    options?.sessions,
  );

  return {
    tableCore: {
      ...tableCore,
      writeImageMetadata: registered.writeImageMetadata,
      secretTables: registered.secretTables,
      policyTables: registered.policyTables,
      brokerTables: registered.brokerTables,
    },
    exposures,
    access: registered.access,
    openMoveTickets: registered.moves?.openTickets ?? null,
    activity: registered.activity,
    idleSleep: registered.idleSleep,
    watchdog: registered.watchdog,
    sessions: registered.sessions,
    wakeProxy: registered.wakeProxy,
    https: registered.https,
    tailnetNames: registered.tailnetNames,
    setupPrograms: registered.setupPrograms,
    openGuestProgram: registered.openGuestProgram,
    forImps: {
      checks: {
        requireCheck: makeRequireCheck({
          transact: tableCore.transact,
          readImp: tableCore.imps.readImp,
        }),
      },
      encodeClaim: tableCore.encodeClaim,
      readClaimToken: tableCore.readClaimToken,
      moveClaims: createMoveClaims(tableCore),
      moveFileHolds: createMoveFileHolds(tableCore),
      impParts: {
        stop: [...registered.earlyParts, ...(options?.stopParts ?? [])],
        fieldPresenters: collectImpFieldPresenters(publicParts, registered.earlyParts),
      },
      urls: {
        readPublicUrl: (imp: Readonly<{ id: string; project: string | null; name: string }>) =>
          registered.publicExposure?.readUrl({ ...imp, id: toTagged<ImpID>(imp.id) }) ??
          Promise.resolve(null),
        formatHttpsUrl: registered.https?.formatUrl ?? (() => null),
      },
      sessions: {
        countSessions: (imp: ImpRecord) =>
          registered.sessions?.countSessions({
            ...imp,
            vmID: imp.vmId,
            sleepVMID: imp.sleepVMID,
          }) ?? Promise.resolve(undefined),
        readLegacySessions: registered.sessions?.readLegacySessions,
      },
      inners: {
        forget: registered.activity?.forget ?? (() => {}),
      },
    },
    readCredential,
    audit: registered.audit,
    revocations: registered.revocations,
    earlyParts: registered.earlyParts,
    startParts: [...registered.earlyParts, ...(options?.startParts ?? [])],
    holdServicePorts: registered.holdServicePorts,
    createRuntimeParts: (...args: Parameters<typeof registered.createRuntimeParts>) => {
      const parts = registered.createRuntimeParts(...args);

      return {
        parts: options?.parts === 'none' ? [] : parts,
        apiParts: {
          parts,
          selection: options?.parts === 'none' ? ('inner' as const) : ('all' as const),
          readCredential,
        },
      };
    },
  };
}

function requireGuestRuntime(): never {
  throw new Error('Table-only assembly does not supply a guest driver');
}
