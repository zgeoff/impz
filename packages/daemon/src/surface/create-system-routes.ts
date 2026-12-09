import { SYSTEM_FEATURES } from '@impz/api';
import type { SystemInfo } from '@impz/api';
import packageJson from '../../package.json' with { type: 'json' };
import { countBootStatuses } from '../imps/imps/boot-status';
import type { RecordsStatus } from '../network/https/https-service';
import type { ImpRecord } from '../platform/db/list-imps';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import type { SurfaceConfig } from './surface-config';

export function createSystemRoutes(os: RpcImplementer, deps: RouterDeps) {
  return {
    info: os.system.info.handler(() => readSystemInfo(deps)),
    features: os.system.features.handler(() => ({
      version: packageJson.version,
      features: readFeatures(deps),
    })),
    gc: os.system.gc.handler((context) =>
      deps.gc.runGc({
        guard: context.context.requireLive,
        isDryRun: context.input.dryRun ?? false,
        isOrphans: context.input.orphans ?? false,
        isSecretFiles: context.input.secretFiles ?? false,
        isRemoveSecretFiles: context.input.removeSecretFiles ?? false,
      }),
    ),
    copyDatabase: os.system.copyDatabase.handler(async (context) => {
      await context.context.requireLive();

      const copy = await deps.writeDatabaseCopy(context.input.name ?? buildCopyName(deps.now()));

      // A restore script prints these fields in this order.
      return {
        path: copy.path,
        sizeBytes: copy.sizeBytes,
        lastMigration: copy.lastMigration,
        impVersion: packageJson.version,
        createdAt: copy.createdAt,
        integrity: copy.integrity,
      };
    }),
  };
}

const GUEST_INFO: NonNullable<SystemInfo['guest']> = { scratchDir: '/tmp', isClearedOnBoot: false };

async function readSystemInfo(deps: RouterDeps): Promise<SystemInfo> {
  const [imps, usage, tailscale, storage, defaultImage, artifactFiles] = await Promise.all([
    deps.imps.listImpRecords(),
    deps.governor.readUsage(),
    deps.readTailscale(),
    deps.diskBudget.readStatus(),
    deps.images.findDefaultImage(),
    deps.artifacts.checkFiles(),
  ]);

  const running = imps.filter((imp) => imp.state === 'running');

  // a sleeper that the governor admitted to wake already counts in its reservation
  const sleeping = imps.filter(
    (imp) => imp.state === 'sleeping' && !deps.governor.isAdmitted(imp.id),
  );

  return {
    version: packageJson.version,
    ramBudgetMib: deps.config.ramBudgetMib,
    ramUsedMib: usage.usedMib,
    ramReservedMib: usage.reservedMib,
    ramCommittedMib: running.reduce((sum, imp) => sum + imp.maxMemoryMib, 0),
    ramPriorityKeptMib: usage.priorityKeptMib,
    ramSleepingMib: sleeping.reduce((sum, imp) => sum + imp.memoryMib, 0),
    ramPrioritySleepingMib: sleeping
      .filter((imp) => deps.governor.isPriority(imp.name))
      .reduce((sum, imp) => sum + imp.memoryMib, 0),
    awakeCount: running.length,
    impCount: imps.length,
    sessionCount: await countAllSessions(imps, deps.imps.countSessions),
    bootStatus: await countBootStatuses(imps, deps.imps.readBootStatus),
    firecrackerVersion: deps.firecrackerVersion,
    guestArch: deps.config.guestArch,
    guestKernel: deps.systemFiles.guestKernel,
    systemDrive: deps.systemFiles.systemDrive,
    guest: GUEST_INFO,
    storage: {
      backend: deps.storage.kind,
      ...storage,
      impDiskBytes: imps.reduce((sum, imp) => sum + imp.diskBytes, 0),
    },
    tailscale: {
      enabled: deps.config.tailscaleEnabled,
      state: tailscale.state,
      hostname: tailscale.hostname,
      ip: tailscale.ip,
      names: deps.readTailnetNames?.() ?? null,
    },
    cpu: deps.imps.readCpuHost(),
    rebootReason: deps.imps.readRebootReason(),
    defaults: { memoryMib: deps.config.defaultMemoryMib, image: defaultImage?.name ?? null },
    egress: { isEnforced: deps.egress.isEnforced() },
    ksm: readKsmInfo(deps, running, usage.headroomMib),
    public: readPublicInfo(deps.config, imps, deps.publicRecords.readStatus()),
    https: await readHttpsInfo(deps),
    features: readFeatures(deps),
    ...readIdentityInfo(deps),
    host: await deps.readHostInfo(),
    artifacts: artifactFiles,
  };
}

async function countAllSessions(
  imps: readonly ImpRecord[],
  count: (imp: ImpRecord) => Promise<number | undefined>,
): Promise<number> {
  const counts = await Promise.all(imps.map((imp) => count(imp)));

  return counts.reduce<number>((sum, each) => sum + (each ?? 0), 0);
}

function readKsmInfo(
  deps: RouterDeps,
  running: readonly ImpRecord[],
  headroomMib: number,
): SystemInfo['ksm'] {
  const stats = deps.config.ksm === null ? null : (deps.readKsmHostStats?.() ?? null);

  if (stats === null) {
    return null;
  }

  return {
    ...stats,
    headroomMib,
    unmergeable: running.filter((imp) => deps.imps.isUnmergeable(imp.id)).length,
  };
}

function readPublicInfo(
  config: SurfaceConfig,
  imps: readonly ImpRecord[],
  records: RecordsStatus | null,
): SystemInfo['public'] {
  const ip = config.https?.public?.ip;

  if (ip === undefined) {
    return null;
  }

  return {
    ip,
    imps: imps.filter((imp) => imp.publicAuth !== null).length,
    records:
      records === null
        ? null
        : { isOk: records.isOk, error: records.error, at: new Date(records.at) },
  };
}

async function readHttpsInfo(deps: RouterDeps): Promise<SystemInfo['https']> {
  const https = deps.config.https;

  if (https === null) {
    return null;
  }

  const token = deps.checkDnsToken === null ? null : await deps.checkDnsToken();

  return {
    domain: https.domain,
    apiHost: https.apiHost,
    dnsToken:
      token === null ? null : { isOk: token.isOk, error: token.error, at: new Date(token.at) },
  };
}

function readFeatures(deps: RouterDeps): typeof SYSTEM_FEATURES {
  return {
    ...SYSTEM_FEATURES,
    secretIdentity: deps.broker.readIdentityIssuer() !== null,
    moveSets: deps.config.moves.sets,
  };
}

function readIdentityInfo(deps: RouterDeps): Pick<SystemInfo, 'identity'> {
  const issuer = deps.broker.readIdentityIssuer();

  return issuer === null ? {} : { identity: { issuer } };
}

function buildCopyName(now: number): string {
  const stamp = new Date(now).toISOString().slice(0, 19).replaceAll(/[-:]/gu, '').replace('T', '-');

  return `imp-${stamp}`;
}
