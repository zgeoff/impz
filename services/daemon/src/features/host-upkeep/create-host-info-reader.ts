import { SYSTEM_FEATURES } from '@impz/api';
import type { SystemInfo } from '@impz/api';
import type { ImpRecord } from '../../platform/db/list-imps';
import { requireAnswer } from '../../platform/process/require-answer';
import { buildHostAnswers } from './build-host-answers';
import { countBootStatuses } from './count-boot-statuses';
import { readHostInfo } from './read-host-info';
import type { HostFacts, HostInfoDeps } from './types';

const GUEST_INFO: NonNullable<SystemInfo['guest']> = { scratchDir: '/tmp', isClearedOnBoot: false };

export function createHostInfoReader(deps: HostInfoDeps) {
  const facts = deps.facts;
  const config = facts.config;
  const imps = facts.imps;
  const answers = buildHostAnswers(deps.parts, deps.clock);

  const readFlags = (): typeof SYSTEM_FEATURES => ({
    ...SYSTEM_FEATURES,
    secretIdentity: facts.readIdentityIssuer() !== null,
    moveSets: config.moves.sets,
    ...answers.flags,
  });

  const readInfo = async (): Promise<SystemInfo> => {
    const [records, usage, tailscale, storage] = await requireAnswer(deps.clock, 'host facts', () =>
      Promise.all([
        imps.listImpRecords(),
        facts.memory.readUsage(),
        facts.readTailscale(),
        facts.readDiskStatus(),
      ]),
    );

    const running = records.filter((imp) => imp.state === 'running');

    // a sleeper that the governor admitted to wake already counts in its reservation
    const sleeping = records.filter(
      (imp) => imp.state === 'sleeping' && !facts.memory.isAdmitted(imp.id),
    );

    const [sessionCount, bootStatus, sections] = await Promise.all([
      requireAnswer(deps.clock, 'sessions', () => countAllSessions(records, imps.countSessions)),
      requireAnswer(deps.clock, 'boot', () => countBootStatuses(records, imps.readBootStatus)),
      answers.readInfo({
        defaults: async () => {
          const image = await facts.findDefaultImage();

          return { memoryMib: config.defaultMemoryMib, image: image?.name ?? null };
        },
        artifacts: () => facts.checkArtifactFiles(),
        host: () => readHostInfo(facts.hardware),
        https: () => Promise.resolve(null),
        cpu: () => Promise.resolve(imps.readCpuHost()),
        rebootReason: () => Promise.resolve(imps.readRebootReason()),
        egress: () => Promise.resolve({ isEnforced: facts.isEgressEnforced() }),
        ksm: () => readKsmInfo(facts, running, usage.headroomMib),
        public: () => Promise.resolve(readPublicInfo(facts, records)),
        identity: () => Promise.resolve(readIdentityInfo(facts)),
      }),
    ]);

    return {
      version: facts.version,
      ramBudgetMib: config.ramBudgetMib,
      ramUsedMib: usage.usedMib,
      ramReservedMib: usage.reservedMib,
      ramCommittedMib: running.reduce((sum, imp) => sum + imp.maxMemoryMib, 0),
      ramPriorityKeptMib: usage.priorityKeptMib,
      ramSleepingMib: sleeping.reduce((sum, imp) => sum + imp.memoryMib, 0),
      ramPrioritySleepingMib: sleeping
        .filter((imp) => facts.memory.isPriority(imp.name))
        .reduce((sum, imp) => sum + imp.memoryMib, 0),
      awakeCount: running.length,
      impCount: records.length,
      sessionCount,
      bootStatus,
      firecrackerVersion: facts.firecrackerVersion,
      guestArch: config.guestArch,
      guestKernel: facts.systemFiles.guestKernel,
      systemDrive: facts.systemFiles.systemDrive,
      guest: GUEST_INFO,
      storage: {
        backend: facts.storageKind,
        ...storage,
        impDiskBytes: records.reduce((sum, imp) => sum + imp.diskBytes, 0),
      },
      tailscale: {
        enabled: config.tailscaleEnabled,
        state: tailscale.state,
        hostname: tailscale.hostname,
        ip: tailscale.ip,
        names: facts.readTailnetNames?.() ?? null,
      },
      ...sections,
      features: readFlags(),
    };
  };

  return { readFlags, readInfo };
}

async function countAllSessions(
  imps: readonly ImpRecord[],
  count: (imp: ImpRecord) => Promise<number | undefined>,
): Promise<number> {
  const counts = await Promise.all(imps.map((imp) => count(imp)));

  return counts.reduce<number>((sum, each) => sum + (each ?? 0), 0);
}

async function readKsmInfo(
  facts: HostFacts,
  running: readonly ImpRecord[],
  headroomMib: number,
): Promise<SystemInfo['ksm']> {
  if (facts.config.ksm === null || facts.readKsmStats === null) {
    return null;
  }

  const stats = await facts.readKsmStats();

  if (stats === null) {
    return null;
  }

  return {
    ...stats,
    headroomMib,
    unmergeable: running.filter((imp) => facts.imps.isUnmergeable(imp.id)).length,
  };
}

function readPublicInfo(facts: HostFacts, imps: readonly ImpRecord[]): SystemInfo['public'] {
  const ip = facts.config.https?.public?.ip;

  if (ip === undefined) {
    return null;
  }

  const records = facts.readRecordsStatus();

  return {
    ip,
    imps: imps.filter((imp) => imp.publicAuth !== null).length,
    records:
      records === null
        ? null
        : { isOk: records.isOk, error: records.error, at: new Date(records.at) },
  };
}

function readIdentityInfo(facts: HostFacts): SystemInfo['identity'] {
  const issuer = facts.readIdentityIssuer();

  return issuer === null ? undefined : { issuer };
}
