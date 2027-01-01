import type { Config } from '../config';
import { isRefused } from '../core/tables/refused';
import { createCheckpointPins } from '../features/checkpoints/create-checkpoint-pins';
import { createCommands } from '../features/commands/create-commands';
import { createGuestServices } from '../features/guest-services/create-guest-services';
import { wireHttpsService } from '../features/https/wire-https-service';
import { createIdleSleep } from '../features/idle-sleep/create-idle-sleep';
import { createLeases } from '../features/leases/create-leases';
import { createSessions } from '../features/sessions/create-sessions';
import { createEndedSessions } from '../features/sign-in/sessions/create-ended-sessions';
import { readServePorts } from '../features/tailnet-names/read-serve-ports';
import { createTunnels } from '../features/tunnels/create-tunnels';
import { createWatchdog } from '../features/watchdog/create-watchdog';
import { ImpdError } from '../platform/errors/impd-error';
import { createGuestActivity } from '../services/guest-activity/create-guest-activity';
import type { createPreparedSessions } from '../services/programs/create-prepared-sessions';
import type { createPrograms } from '../services/programs/create-programs';
import type { createWakeProxy } from '../services/wake-proxy/create-wake-proxy';
import { assembleMoves } from './assemble-moves';
import { assemblePublicExposure } from './assemble-public-exposure';
import { assembleTailnetNames } from './assemble-tailnet-names';
import { assembleTelemetry } from './assemble-telemetry';
import { buildCheckpointStore } from './build-checkpoint-store';
import type { ForkHost } from './build-fork-deps';
import { buildLeaseDeps } from './build-lease-deps';
import { buildWatchdogDrivers } from './build-watchdog-drivers';
import { createCommandDeps } from './create-command-deps';
import type { ImpdFirewall } from './create-impd-firewall';
import { createProgramAccess } from './create-program-access';
import { createSessionDeps } from './create-session-deps';
import { createTunnelDeps } from './create-tunnel-deps';
import type { ImpdDeps } from './impd-deps';
import type { Part, PartCore, PartSources, Registered } from './types';
import { wireGuestServiceDeps } from './wire-guest-service-deps';
import { wireHttpsDeps } from './wire-https-deps';
import { wireTicketHost } from './wire-ticket-host';
import { wireWatchdogDeps } from './wire-watchdog-deps';

export type CommandDeps = Parameters<typeof createCommands>[0];

export type GuestServiceDeps = Parameters<typeof createGuestServices>[0];

export type LeaseDeps = Parameters<typeof createLeases>[0];

export type TunnelDeps = Parameters<typeof createTunnels>[0];

export type WatchdogDeps = Parameters<typeof createWatchdog>[0];

interface SharedParts extends Pick<
  Parameters<typeof wireTicketHost>[2],
  'checkpoints' | 'grantCopies' | 'movePorts'
> {
  readonly core: PartCore;
  readonly firewall: Pick<ImpdFirewall, 'policies' | 'secrets'>;
  readonly wakeProxy: ReturnType<typeof createWakeProxy>;
  readonly programs: ReturnType<typeof createPrograms>;
  readonly preparedSessions: ReturnType<typeof createPreparedSessions>;
  readonly readViewImp: Parameters<typeof createWakeProxy>[0]['imps']['readImp'];
  readonly listParts: () => readonly Part[];
}

export type GuestParts = ReturnType<typeof createGuestParts>;

// The parts that work with what runs in a guest, which an impd without parts leaves out
export function createGuestParts(
  config: Config,
  deps: Readonly<ImpdDeps>,
  sources: Readonly<PartSources>,
  shared: Readonly<SharedParts>,
) {
  const now = deps.clock.now;
  const core = shared.core;
  const imps = sources.core.imps;
  const files = sources.saved.files;
  const wakeProxy = shared.wakeProxy;
  const programs = shared.programs;
  const audit = sources.access.audit;
  const captures = sources.core.captures;
  const readTailscale = sources.readTailscale;
  const revocations = sources.access.revocations;
  const activity = createGuestActivity();
  const httpsConfig = config.https;

  const site =
    httpsConfig === null
      ? null
      : {
          config: httpsConfig,
          https: wireHttpsService({
            ...wireHttpsDeps(httpsConfig, { ...deps, config, readTailscale }),
            readServePorts: () => readServePorts(deps.runCommand),
            config: httpsConfig,
            imps: core.imps,
            proxy: wakeProxy,
          }),
        };

  const https = site?.https ?? null;

  const publicExposure = assemblePublicExposure(
    { ...core, readViewImp: shared.readViewImp },
    wakeProxy,
    site,
    now,
  );

  const tailnetNames = assembleTailnetNames(core, wakeProxy, {
    ...deps,
    config,
    readTailscale,
    hostID: sources.self.id,
  });

  const sessions = createSessions(
    createSessionDeps(core, {
      programs,
      now,
      dataDir: config.dataDir,
      limits: config.sessionLog,
      createLog: deps.imps?.createLog,
      startTimer: deps.clock.schedule,
      withRoom: files.withRoom,
      dialImp: imps.dialImp,
    }),
  );

  const guestServices = createGuestServices(
    wireGuestServiceDeps(core, {
      runtime: core.programRuntime,
      readLegacyServices: (id) => imps.readSleptServices({ id }),
      clock: deps.clock,
    }),
  );

  const watchdog = createWatchdog(
    wireWatchdogDeps(core, {
      settings: config,
      now,
      ...buildWatchdogDrivers({
        now,
        runtime: imps,
        files,
        captureDiagnosis: captures.captureDiagnosis,
      }),
    }),
  );

  const idleSleep = createIdleSleep({
    settings: config,
    trySleep: imps.trySleep,
    readParked: imps.readParked,
    transact: core.transact,
    imps: core.imps,
  });

  const programAccess = createProgramAccess(core, {
    programs,
    preparedSessions: shared.preparedSessions,
    audit,
    now,
  });

  const { part: movesPart, ...moves } = assembleMoves(
    {
      ...core,
      self: { issuer: sources.self.key.kid, key: sources.self.key },
      testCidr: config.moves.testCidr,
      clock: deps.clock,
    },
    wireTicketHost(config, deps, {
      core,
      self: sources.self,
      imps,
      checkpoints: shared.checkpoints,
      captureDisk: captures.captureDisk,
      governed: sources.core,
      files,
      grants: shared.firewall.secrets,
      grantCopies: shared.grantCopies,
      policies: shared.firewall.policies,
      storage: sources.storage,
      movePorts: shared.movePorts,
      mayMove: core.exposures.mayMove,
      releaseName: tailnetNames.releaseName,
      audit,
      readTailscale,
    }),
  );

  const services: readonly Registered[] = [activity, programs, wakeProxy];

  const features: readonly Registered[] = [
    https ?? { name: 'https', readHostInfo: () => Promise.resolve(null) },
    tailnetNames,
    watchdog,
    idleSleep,
    publicExposure,
    assembleTelemetry(
      {
        ...core,
        flushSpans: sources.flushSpans,
        telemetry: {
          readRam: async () => {
            const usage = await sources.core.governor.readUsage();

            return { usedMib: usage.usedMib, budgetMib: config.ramBudgetMib };
          },
          readDiskUse: files.readDiskUse,
          readUsage: imps.readUsage,
        },
      },
      shared.listParts,
    ),
    sessions,
    createCommands(createCommandDeps(core, programAccess)),
    createTunnels(createTunnelDeps(core, { audit, now }, core.programRuntime)),
    guestServices,
    createLeases(buildLeaseDeps(core)),
    movesPart,
  ];

  const holdServicePorts: ForkHost['holdServicePorts'] = async (id, hold) => {
    const held = await guestServices.holdServicePorts(id, hold);

    if (isRefused(held)) {
      throw new ImpdError(held.code, { message: held.message, data: held.data });
    }

    return held;
  };

  return {
    services,
    features,
    https,
    activity,
    idleSleep,
    watchdog,
    sessions,
    holdServicePorts,
    programAccess,
    checkpointPins: createCheckpointPins({ ...core, store: buildCheckpointStore(deps.db) }),
    endedSessions: createEndedSessions({ ...core, revocations, now }),
    moves,
  };
}
