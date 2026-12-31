import type { Fit, FitInput, OutdatedPart, StorageGc, SystemInfo } from '@impz/api';
import type { Clock } from '@zgeoff/std';
import type { ApiPart } from '../../api/types';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { LiveCredential, LiveGuard } from '../../platform/db/types';
import type { HostResources } from '../../vm/host/host-resources';

interface HostSettings {
  readonly ramBudgetMib: number;
  readonly defaultMemoryMib: number;
  readonly guestArch: SystemInfo['guestArch'];
  readonly tailscaleEnabled: boolean;
  readonly ksm: object | null;
  readonly https: { readonly public: { readonly ip: string } | null } | null;
  readonly moves: { readonly sets: boolean };
}

export interface BootStatus {
  readonly coldBootReason?: string;
  readonly outdated?: readonly OutdatedPart[];
}

interface HostImps {
  readonly listImpRecords: () => Promise<readonly ImpRecord[]>;
  readonly countSessions: (imp: ImpRecord) => Promise<number | undefined>;
  readonly readBootStatus: (imp: ImpRecord) => Promise<BootStatus>;
  readonly readCpuHost: () => NonNullable<SystemInfo['cpu']>;
  readonly readRebootReason: () => string | null;
  readonly isUnmergeable: (id: string) => boolean;
}

interface HostMemory {
  readonly readUsage: () => Promise<{
    readonly usedMib: number;
    readonly reservedMib: number;
    readonly headroomMib: number;
    readonly priorityKeptMib: number;
  }>;
  readonly isAdmitted: (id: string) => boolean;
  readonly isPriority: (name: string) => boolean;
}

export interface HardwareSources {
  readonly isHugePages: boolean;
  readonly host: Pick<HostResources, 'readKernel' | 'readCpuInfo' | 'hugePages'>;
  readonly readBootTemplateCount: (() => Promise<number>) | null;
}

interface DatabaseCopyFile {
  readonly path: string;
  readonly sizeBytes: number;
  readonly lastMigration: string;
  readonly createdAt: Date;
  readonly integrity: string;
}

type DiskStatus = Omit<SystemInfo['storage'], 'backend' | 'impDiskBytes'>;

type TailnetStatus = Pick<SystemInfo['tailscale'], 'state' | 'hostname' | 'ip'>;

type KsmStats = Omit<NonNullable<SystemInfo['ksm']>, 'headroomMib' | 'unmergeable'>;

interface CleanUpAsk {
  readonly guard: LiveGuard;
  readonly isDryRun: boolean;
  readonly isOrphans: boolean;
  readonly isSecretFiles: boolean;
  readonly isRemoveSecretFiles: boolean;
}

export interface HostFacts {
  readonly version: string;
  readonly config: HostSettings;
  readonly firecrackerVersion: string | null;
  readonly systemFiles: Pick<SystemInfo, 'guestKernel' | 'systemDrive'>;
  readonly storageKind: SystemInfo['storage']['backend'];
  readonly imps: HostImps;
  readonly memory: HostMemory;
  readonly readDiskStatus: () => Promise<DiskStatus>;
  readonly readTailscale: () => Promise<TailnetStatus>;
  readonly readTailnetNames: (() => SystemInfo['tailscale']['names']) | null;
  readonly readKsmStats: (() => KsmStats | null | Promise<KsmStats | null>) | null;
  readonly hardware: HardwareSources;
  readonly readRecordsStatus: () => {
    readonly isOk: boolean;
    readonly error: string | null;
    readonly at: number;
  } | null;
  readonly readIdentityIssuer: () => string | null;
  readonly findDefaultImage: () => Promise<{ readonly name: string } | undefined>;
  readonly checkArtifactFiles: () => Promise<NonNullable<SystemInfo['artifacts']>>;
  readonly isEgressEnforced: () => boolean;
}

interface UpkeepWork {
  readonly runGc: (ask: CleanUpAsk) => Promise<StorageGc>;
  readonly writeDatabaseCopy: (name: string) => Promise<DatabaseCopyFile>;
}

export interface HostInfoDeps {
  readonly facts: HostFacts;
  readonly parts: readonly ApiPart[];
  readonly clock: Pick<Clock, 'now' | 'schedule'>;
}

export interface HostUpkeepDeps extends HostInfoDeps {
  readonly listParked: () => readonly { readonly id: string }[];
  readonly work: UpkeepWork;
  readonly readFit: (input: FitInput, live: LiveCredential) => Promise<Fit>;
  readonly requireLive: (
    principal: LiveCredential['principal'],
    queries?: Parameters<LiveGuard>[0],
  ) => Promise<LiveCredential>;
}
