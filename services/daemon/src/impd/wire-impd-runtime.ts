import type { Config } from '../config';
import type { Files } from '../core/files/types';
import { buildPeerRanges } from '../host-net/net/build-peer-ranges';
import { findHttpsLabel } from '../platform/http/proxy/https-config';
import type { ForwardedPeers } from '../services/wake-proxy/forwarded-peers';
import { buildUploadsDir } from '../vm/storage/build-imp-paths';
import { buildWakeProxyAssembly } from './build-wake-proxy-assembly';
import type { ProxyDrivers } from './build-wake-proxy-assembly';
import { buildWatchdogDrivers } from './build-watchdog-drivers';
import type { Counters } from './create-impd-tables';
import { createImpdTables } from './create-impd-tables';
import type { HostSelf, TunnelImps } from './create-parts';
import { createSessionsLink } from './create-sessions-link';
import type { SessionRuntime } from './create-sessions-link';
import type { ImpdBoundaries, ImpdDeps } from './impd-deps';
import type {
  CommandDrivers,
  GuestServiceDrivers,
  IdleSleepAssembly,
  WatchdogRuntime,
} from './types';

type Runtime = Omit<CommandDrivers['programRuntime'], 'dial' | 'findPaths'> &
  Counters &
  TunnelImps &
  SessionRuntime &
  Omit<IdleSleepAssembly, 'settings'> &
  WatchdogRuntime &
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
  readonly readFiles: () => Pick<Files, 'withRoom'>;
  readonly createAudit: NonNullable<CommandDrivers['createAudit']>;
  readonly peers: ForwardedPeers;
  readonly boundaries: Pick<
    ImpdBoundaries,
    'parts' | 'startParts' | 'stopParts' | 'extraTablePart' | 'claimOwners'
  >;
}

export function wireImpdRuntime(config: Config, deps: Readonly<ImpdDeps>, ports: RuntimePorts) {
  const { self, boundaries, readImps, readFiles, createAudit, peers, ...registration } = ports;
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
      openGuest: (target, options) => readImps().openGuest(target, options),
    }),
    moves: {
      readSelf: () => self,
      isPeerAddress: buildPeerRanges(config.moves.testCidr).isAllowed,
    },
    idleSleep: {
      settings: config,
      trySleep: (attempt) => readImps().trySleep(attempt),
      readParked: (id) => readImps().readParked(id),
    },
    watchdog: { settings: config, now: deps.clock.now, ...buildWatchdogDrivers(readImps) },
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
  readonly tunnelImps: TunnelImps;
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
        withImp: (target, work, options) => readRuntime().withImp(target, work, options),
        dial: (imp) => readRuntime().dialImp(imp),
        findPaths: deps.storage.resolveImpPaths,
      },
      agent: deps.agent,
      now: deps.clock.now,
      createAudit,
    },
    tunnelImps: {
      readImpRecord: (reference) => readRuntime().readImpRecord(reference),
      readImp: (target) => readRuntime().readImp(target),
      openDial: (...args) => readRuntime().openDial(...args),
      openListener: (...args) => readRuntime().openListener(...args),
      openAccept: (...args) => readRuntime().openAccept(...args),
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
