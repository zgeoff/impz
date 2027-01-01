import type { Config } from '../config';
import { findHttpsLabel } from '../core/create/find-https-label';
import type { Files } from '../core/files/types';
import type { ImpRecord } from '../platform/db/list-imps';
import type { ImpTarget } from '../platform/db/read-imp-by-target';
import type { TailscaleStatus } from '../services/access/auth/tailscale-status';
import type { ForwardedPeers } from '../services/wake-proxy/forwarded-peers';
import { buildUploadsDir } from '../vm/storage/build-imp-paths';
import { buildWakeProxyAssembly } from './build-wake-proxy-assembly';
import type { ProxyDrivers } from './build-wake-proxy-assembly';
import { buildWatchdogDrivers } from './build-watchdog-drivers';
import type { Counters } from './create-impd-tables';
import { createImpdTables } from './create-impd-tables';
import type { HostSelf } from './create-parts';
import { createSessionsLink } from './create-sessions-link';
import type { SessionRuntime } from './create-sessions-link';
import type { ImpdBoundaries, ImpdDeps } from './impd-deps';
import type {
  CommandDrivers,
  GuestServiceDrivers,
  IdleSleepAssembly,
  TelemetryAssembly,
  WatchdogPorts,
  WatchdogRuntime,
} from './types';

interface StartTurns {
  readonly withImp: <Result>(
    target: ImpTarget,
    work: (imp: ImpRecord) => Promise<Result>,
    options: Readonly<{ signal?: AbortSignal; startsGuest: true }>,
  ) => Promise<Result>;
}

type Runtime = Pick<CommandDrivers['programRuntime'], 'openGuest'> &
  StartTurns &
  Counters &
  SessionRuntime &
  Omit<IdleSleepAssembly, 'settings'> &
  WatchdogRuntime &
  Pick<TelemetryAssembly, 'readUsage'> &
  Pick<ProxyDrivers, 'openGuest'> &
  Pick<GuestServiceDrivers['runtime'], 'openGuest'> & {
    readonly dialImp: GuestServiceDrivers['runtime']['dial'];
    readonly readSleptServices: (
      imp: Readonly<{ id: string }>,
    ) => ReturnType<GuestServiceDrivers['readLegacyServices']>;
  };

interface RuntimePorts extends Pick<
  NonNullable<Parameters<typeof createImpdTables>[3]>,
  'stopping' | 'checkList' | 'flushSpans' | 'followImpRows' | 'https' | 'tailnetNames'
> {
  readonly self: HostSelf;
  readonly readImps: () => Runtime;
  readonly readFiles: () => Pick<Files, 'listFiles' | 'withRoom' | 'readDiskUse'>;
  readonly readRamUsage: () => Promise<{ readonly usedMib: number }>;
  readonly readDiagnosisCapture: WatchdogPorts['readCapture'];
  readonly createAudit: NonNullable<CommandDrivers['createAudit']>;
  readonly peers: ForwardedPeers;
  readonly readTailscale: () => Promise<Pick<TailscaleStatus, 'hostname'>>;
  readonly boundaries: Pick<
    ImpdBoundaries,
    'parts' | 'startParts' | 'stopParts' | 'extraTablePart' | 'claimOwners'
  >;
}

export function wireImpdRuntime(config: Config, deps: Readonly<ImpdDeps>, ports: RuntimePorts) {
  const {
    self,
    boundaries,
    readImps,
    readFiles,
    readRamUsage,
    readDiagnosisCapture,
    createAudit,
    peers,
    readTailscale,
    ...registration
  } = ports;

  // An older tailnet node can hold the configured name, so the live name can differ from it.
  const readTailnetHost = async (): Promise<string> => {
    const status = await readTailscale();

    return status.hostname ?? config.tailscaleHostname;
  };

  const { counters, ...bindings } = buildRuntimeBindings(deps, readImps, createAudit);

  return createImpdTables(deps.db, counters, findHttpsLabel(config.https), {
    ...registration,
    parts: boundaries.parts,
    startParts: boundaries.startParts ?? [],
    stopParts: boundaries.stopParts ?? [],
    extraTablePart: boundaries.extraTablePart,
    claimOwners: boundaries.claimOwners,
    ...bindings,
    wakeProxy: buildWakeProxyAssembly(config, {
      ...deps,
      peers,
      readTailnetHost: config.tailscaleEnabled ? readTailnetHost : null,
      openGuest: (target, options) => readImps().openGuest(target, options),
    }),
    moves: {
      readSelf: () => self,
      testCidr: config.moves.testCidr,
      clock: deps.clock,
    },
    idleSleep: {
      settings: config,
      trySleep: (attempt) => readImps().trySleep(attempt),
      readParked: (id) => readImps().readParked(id),
    },
    watchdog: {
      settings: config,
      now: deps.clock.now,
      ...buildWatchdogDrivers({
        now: deps.clock.now,
        readRuntime: readImps,
        readFiles,
        readCapture: readDiagnosisCapture,
      }),
    },
    telemetry: {
      readRam: async () => {
        const usage = await readRamUsage();

        return { usedMib: usage.usedMib, budgetMib: config.ramBudgetMib };
      },
      readDiskUse: () => readFiles().readDiskUse(),
      readUsage: (vmID) => readImps().readUsage(vmID),
    },
    sessions: createSessionsLink(config, deps, readImps, readFiles),
    uploadFolder: buildUploadsDir(config.dataDir),
    dataDir: config.dataDir,
  });
}

function buildRuntimeBindings(
  deps: Readonly<ImpdDeps>,
  readRuntime: () => Runtime,
  createAudit: NonNullable<CommandDrivers['createAudit']>,
): {
  readonly counters: Counters;
  readonly commands: CommandDrivers;
  readonly guestServices: GuestServiceDrivers;
} {
  return {
    counters: {
      countTurnQueue: (id) => readRuntime().countTurnQueue(id),
      withImp: (target, work) => readRuntime().withImp(target, work),
      requireRunningImp: (imp) => readRuntime().requireRunningImp(imp),
      tracker: { count: (id, kind) => readRuntime().tracker.count(id, kind) },
    },
    commands: {
      programRuntime: {
        openGuest: (target, options) => readRuntime().openGuest(target, options),
        withImp: (target, work, options) =>
          readRuntime().withImp(target, work, { ...options, startsGuest: true }),
        dial: (imp) => readRuntime().dialImp(imp),
        findPaths: deps.storage.resolveImpPaths,
      },
      agent: deps.agent,
      now: deps.clock.now,
      createAudit,
    },
    guestServices: {
      runtime: {
        openGuest: (target, options) => readRuntime().openGuest(target, options),
        dial: (imp) => readRuntime().dialImp(imp),
        findPaths: deps.storage.resolveImpPaths,
      },
      readLegacyServices: (id) => readRuntime().readSleptServices({ id }),
      clock: deps.clock,
    },
  };
}
