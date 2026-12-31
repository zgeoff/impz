import packageJson from '../../package.json' with { type: 'json' };
import type { Config } from '../config';
import { GENERATED_NAME_PREFIX } from '../core/create/constants';
import { createFitReader } from '../core/fits/create-fit-reader';
import type { RamGovernor } from '../core/host-memory/ram-governor';
import { readColdVMFit } from '../core/life/start/read-cold-vm-fit';
import { writeDatabaseCopy } from '../platform/db/write-database-copy';
import { requireLiveCredential } from '../services/access/auth/require-live-credential';
import type { HostResources } from '../vm/host/host-resources';
import { UNKNOWN_VERSION } from '../vm/sleep/vm-identity';
import type { HostIdentity } from '../vm/sleep/vm-identity';
import { createFitAnswer } from './create-fit-answer';
import type { FitChecks } from './create-fit-checks';
import type { ImpdStorage } from './create-impd-storage';
import type { HostUpkeepDeps } from './create-parts';
import type { ImpdDeps } from './impd-deps';
import { resolveImpBoundaries } from './resolve-imp-boundaries';
import type { Part } from './types';

type Facts = HostUpkeepDeps['facts'];

type Work = HostUpkeepDeps['work'];

interface UpkeepSources {
  readonly host: Pick<HostResources, 'readKernel' | 'readCpuInfo' | 'hugePages' | 'ksm'>;
  readonly storage: Pick<ImpdStorage, 'images' | 'diskBudget'>;
  readonly services: { readonly gc: Pick<Work, 'runGc'> };
  readonly imps: Facts['imps'] & {
    readonly bootTemplates?: { readonly readReadyCount: () => Promise<number> } | null | undefined;
  };
  readonly governed: {
    readonly governor: RamGovernor;
    readonly identity: HostIdentity;
    readonly operations: Pick<HostUpkeepDeps, 'listParked'>;
    readonly artifacts: { readonly checkFiles: Facts['checkArtifactFiles'] };
  };
  readonly fitChecks: Pick<FitChecks, 'others'>;
  readonly network: {
    readonly broker: Pick<Facts, 'readIdentityIssuer'>;
    readonly egress: { readonly isEnforced: () => boolean };
    readonly publicRecords: { readonly readStatus: Facts['readRecordsStatus'] };
    readonly readTailscale: Facts['readTailscale'];
    readonly tailnetNames: {
      readonly readStatus: NonNullable<Facts['readTailnetNames']>;
    } | null;
  };
}

// Host upkeep asks every other part about the host, so its dependencies wait for the list of them.
export function createHostUpkeepLink(
  config: Config,
  deps: Readonly<ImpdDeps>,
  sources: Readonly<UpkeepSources>,
): (others: readonly Part[]) => HostUpkeepDeps {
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
    imps: sources.imps,
    memory: governed.governor,
    hardware: {
      isHugePages: config.hugePages !== null,
      host: sources.host,
      readBootTemplateCount: sources.imps.bootTemplates?.readReadyCount ?? null,
    },
    readDiskStatus: diskBudget.readStatus,
    readTailscale: network.readTailscale,
    readTailnetNames: network.tailnetNames?.readStatus ?? null,
    readKsmStats: sources.host.ksm?.readHostStats ?? null,
    readRecordsStatus: network.publicRecords.readStatus,
    readIdentityIssuer: network.broker.readIdentityIssuer,
    findDefaultImage: images.findDefaultImage,
    checkArtifactFiles: governed.artifacts.checkFiles,
    isEgressEnforced: network.egress.isEnforced,
  };

  const work: Work = {
    runGc: sources.services.gc.runGc,
    writeDatabaseCopy: (name) =>
      writeDatabaseCopy(deps.db, { diskBudget, dataDir: config.dataDir, name, now }),
  };

  return (others) => ({
    facts,
    work,
    readFit: createHostFit(config, deps, sources, others),
    requireLive: (principal, queries = deps.db) => requireLiveCredential(queries, principal, now()),
    parts: others,
    listParked: governed.operations.listParked,
    clock: deps.clock,
  });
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
