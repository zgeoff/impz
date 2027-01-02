import packageJson from '../../package.json' with { type: 'json' };
import type { Config } from '../config';
import { GENERATED_NAME_PREFIX } from '../core/create/constants';
import { createFitReader } from '../core/fits/create-fit-reader';
import { withRefusal } from '../core/fits/with-refusal';
import type { RamGovernor } from '../core/host-memory/ram-governor';
import { readColdVMFit } from '../core/life/start/read-cold-vm-fit';
import { listStoredImps } from '../core/write-imp/read-stored-imp';
import type { StoredImp } from '../core/write-imp/stored-imp';
import type { ImpDatabase } from '../platform/db/open-database';
import { writeDatabaseCopy } from '../platform/db/write-database-copy';
import { readShares } from '../platform/process/read-shares';
import { requireAnswer } from '../platform/process/require-answer';
import type { HostResources } from '../vm/host/host-resources';
import { parseCpuInfo } from '../vm/sleep/cpu-identity';
import { UNKNOWN_VERSION } from '../vm/sleep/vm-identity';
import type { HostIdentity } from '../vm/sleep/vm-identity';
import { createFitAnswer } from './create-fit-answer';
import type { FitChecks } from './create-fit-checks';
import type { ImpdStorage } from './create-impd-storage';
import type { HostUpkeepDeps } from './create-parts';
import type { ImpdDeps } from './impd-deps';
import { PRIVATE_TABLES } from './private-tables';
import { resolveImpBoundaries } from './resolve-imp-boundaries';
import type { ImpdImages, Part } from './types';

type Facts = HostUpkeepDeps['facts'];

type HostImp = Awaited<ReturnType<Facts['imps']['listImps']>>[number];

type Work = HostUpkeepDeps['work'];

interface UpkeepSources {
  readonly host: Pick<HostResources, 'readKernel' | 'readCpuInfo' | 'hugePages' | 'ksm'>;
  readonly storage: Pick<ImpdImages, 'images'> & Pick<ImpdStorage, 'diskBudget'>;
  readonly cleanUp: Work['cleanUp'];
  readonly imps: Omit<Facts['imps'], 'listImps'> & {
    readonly countSessions: (imp: StoredImp) => ReturnType<HostImp['countSessions']>;
    readonly readBootStatus: (imp: StoredImp) => ReturnType<HostImp['readBootStatus']>;
    readonly bootTemplates?: { readonly readReadyCount: () => Promise<number> } | null | undefined;
  };
  readonly governed: {
    readonly governor: RamGovernor;
    readonly identity: HostIdentity;
    readonly operations: Pick<HostUpkeepDeps, 'listParked'>;
    readonly beginner: Pick<HostUpkeepDeps, 'begin'>;
    readonly artifacts: { readonly checkFiles: Facts['checkArtifactFiles'] };
  };
  readonly fitChecks: Pick<FitChecks, 'others'>;
  readonly network: {
    readonly egress: { readonly isEnforced: () => boolean };
    readonly readTailscale: Facts['readTailscale'];
  };
}

// Host upkeep asks every other part about the host.
export function wireHostUpkeepDeps(
  config: Config,
  deps: Readonly<ImpdDeps>,
  sources: Readonly<UpkeepSources>,
  others: readonly Part[],
): HostUpkeepDeps {
  const now = deps.clock.now;
  const diskBudget = sources.storage.diskBudget;
  const images = sources.storage.images;
  const governed = sources.governed;
  const network = sources.network;
  const firecrackerVersion = governed.identity.firecrackerVersion;

  const facts: Facts = {
    version: packageJson.version,
    config,
    firecrackerVersion: firecrackerVersion === UNKNOWN_VERSION ? null : firecrackerVersion,
    systemFiles: deps.systemFiles.info,
    storageKind: deps.storage.kind,
    imps: {
      listImps: () => listHostImps(deps.db, sources.imps),
      readCpuHost: sources.imps.readCpuHost,
      readRebootReason: sources.imps.readRebootReason,
      isUnmergeable: sources.imps.isUnmergeable,
    },
    memory: governed.governor,
    hardware: {
      isHugePages: config.hugePages !== null,
      host: sources.host,
      parseCpuModel: (cpuInfo) => parseCpuInfo(cpuInfo).cpuModel,
      readBootTemplateCount: sources.imps.bootTemplates?.readReadyCount ?? null,
    },
    readDiskStatus: diskBudget.readStatus,
    readTailscale: network.readTailscale,
    readKsmStats: sources.host.ksm?.readHostStats ?? null,
    findDefaultImage: images.findDefaultImage,
    checkArtifactFiles: governed.artifacts.checkFiles,
    isEgressEnforced: network.egress.isEnforced,
  };

  const work: Work = {
    cleanUp: sources.cleanUp,
    writeDatabaseCopy: (name) =>
      withRefusal(() =>
        writeDatabaseCopy(deps.db, {
          diskBudget,
          dataDir: config.dataDir,
          name,
          now,
          privateTables: PRIVATE_TABLES,
        }),
      ),
  };

  return {
    facts,
    work,
    readFit: createHostFit(config, deps, sources, others),
    begin: governed.beginner.begin,
    parts: others,
    listParked: governed.operations.listParked,
    readShares: (shares) => readShares(deps.clock, shares),
    requireAnswer: (name, read) => requireAnswer(deps.clock, name, read),
    clock: deps.clock,
  };
}

async function listHostImps(db: ImpDatabase, imps: UpkeepSources['imps']): Promise<HostImp[]> {
  const listed = await listStoredImps(db);

  return listed.map((imp) => ({
    id: imp.id,
    name: imp.name,
    state: imp.state,
    memoryMib: imp.memoryMib,
    maxMemoryMib: imp.maxMemoryMib,
    diskBytes: imp.diskBytes,
    countSessions: () => imps.countSessions(imp),
    readBootStatus: () => imps.readBootStatus(imp),
  }));
}

function createHostFit(
  config: Config,
  deps: Readonly<ImpdDeps>,
  sources: Pick<UpkeepSources, 'storage' | 'governed' | 'fitChecks'>,
  others: readonly Part[],
): HostUpkeepDeps['readFit'] {
  const governor = sources.governed.governor;
  const storage = sources.storage;
  const probes = resolveImpBoundaries(deps.imps ?? {}, deps.clock.now, deps.runCommand);

  return createFitAnswer({
    db: deps.db,
    defaultMemoryMib: config.defaultMemoryMib,
    parts: others,
    checks: sources.fitChecks.others,
    readImage: storage.images.resolveCallerImage,
    readFit: createFitReader({
      budgetMib: config.ramBudgetMib,
      readMemoryUse: governor.readUsage,
      readMemoryFit: (ask) => {
        // a create picks a name for an imp that has none, and a priority pattern can match it
        const name = ask.name ?? `${GENERATED_NAME_PREFIX}new`;

        return readColdVMFit({ ...probes, config, readFit: governor.readFit }, { ...ask, name });
      },
      readDiskStatus: storage.diskBudget.readStatus,
    }),
  });
}
