import { SYSTEM_FEATURES } from '@impz/api';
import type { SystemInfo } from '@impz/api';
import packageJson from '../../package.json' with { type: 'json' };
import { buildHostAnswers } from '../api/build-host-answers';
import { countBootStatuses } from '../imps/imps/boot-status';
import type { RecordsStatus } from '../network/https/https-service';
import type { ImpRecord } from '../platform/db/list-imps';
import { requireAnswer } from '../platform/process/require-answer';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import type { SurfaceConfig } from './surface-config';

export function createSystemRoutes(os: RpcImplementer, deps: RouterDeps) {
  const answers = buildHostAnswers(deps.apiParts.parts, deps.clock);

  return {
    info: os.system.info.handler(() => readSystemInfo(deps, answers)),
    features: os.system.features.handler(() => ({
      version: packageJson.version,
      features: { ...readFeatures(deps), ...answers.flags },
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

async function readSystemInfo(
  deps: RouterDeps,
  answers: ReturnType<typeof buildHostAnswers>,
): Promise<SystemInfo> {
  const [imps, usage, tailscale, storage] = await requireAnswer(deps.clock, 'host facts', () =>
    Promise.all([
      deps.imps.listImpRecords(),
      deps.governor.readUsage(),
      deps.readTailscale(),
      deps.diskBudget.readStatus(),
    ]),
  );

  const running = imps.filter((imp) => imp.state === 'running');

  // a sleeper that the governor admitted to wake already counts in its reservation
  const sleeping = imps.filter(
    (imp) => imp.state === 'sleeping' && !deps.governor.isAdmitted(imp.id),
  );

  const [sessionCount, bootStatus, sections] = await Promise.all([
    requireAnswer(deps.clock, 'sessions', () => countAllSessions(imps, deps.imps.countSessions)),
    requireAnswer(deps.clock, 'boot', () => countBootStatuses(imps, deps.imps.readBootStatus)),
    answers.readInfo({
      defaults: async () => {
        const image = await deps.images.findDefaultImage();

        return {
          memoryMib: deps.config.defaultMemoryMib,
          image: image?.name ?? null,
        };
      },
      artifacts: () => deps.artifacts.checkFiles(),
      host: () => deps.readHostInfo(),
      https: () => readHttpsInfo(deps),
      cpu: () => Promise.resolve(deps.imps.readCpuHost()),
      rebootReason: () => Promise.resolve(deps.imps.readRebootReason()),
      egress: () => Promise.resolve({ isEnforced: deps.egress.isEnforced() }),
      ksm: () => readKsmInfo(deps, running, usage.headroomMib),
      public: () =>
        Promise.resolve(readPublicInfo(deps.config, imps, deps.publicRecords.readStatus())),
      identity: () => Promise.resolve(readIdentityInfo(deps).identity),
    }),
  ]);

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
    sessionCount,
    bootStatus,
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
    ...sections,
    features: { ...readFeatures(deps), ...answers.flags },
  };
}

async function countAllSessions(
  imps: readonly ImpRecord[],
  count: (imp: ImpRecord) => Promise<number | undefined>,
): Promise<number> {
  const counts = await Promise.all(imps.map((imp) => count(imp)));

  return counts.reduce<number>((sum, each) => sum + (each ?? 0), 0);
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

async function readKsmInfo(
  deps: RouterDeps,
  running: readonly ImpRecord[],
  headroomMib: number,
): Promise<SystemInfo['ksm']> {
  if (deps.config.ksm === null || deps.readKsmHostStats === null) {
    return null;
  }

  const stats = await deps.readKsmHostStats();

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

function readIdentityInfo(deps: RouterDeps): Pick<SystemInfo, 'identity'> {
  const issuer = deps.broker.readIdentityIssuer();

  return issuer === null ? {} : { identity: { issuer } };
}

function readFeatures(deps: RouterDeps): typeof SYSTEM_FEATURES {
  return {
    ...SYSTEM_FEATURES,
    secretIdentity: deps.broker.readIdentityIssuer() !== null,
    moveSets: deps.config.moves.sets,
  };
}

function buildCopyName(now: number): string {
  const stamp = new Date(now).toISOString().slice(0, 19).replaceAll(/[-:]/gu, '').replace('T', '-');

  return `imp-${stamp}`;
}
