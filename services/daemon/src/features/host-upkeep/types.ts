import type { Fit, FitInput, ImpState, OutdatedPart, SystemInfo } from '@impz/api';
import type { Clock } from '@zgeoff/std';
import type { ApiPart, HostCall, LiveCredential, Principal } from '../../api/types';
import type { Begun } from '../../core/events/types';
import type { Refused } from '../../core/tables/refused';
import type { CleanUpAsk } from './create-clean-up-operation';

interface HostSettings {
  readonly ramBudgetMib: number;
  readonly defaultMemoryMib: number;
  readonly guestArch: SystemInfo['guestArch'];
  readonly tailscaleEnabled: boolean;
  readonly ksm: object | null;
}

export interface BootStatus {
  // why the next wake of a sleeping imp will be a cold boot
  readonly nextBootReason?: string;
  readonly outdated?: readonly OutdatedPart[];
}

export interface HostImp {
  readonly id: string;
  readonly name: string;
  readonly state: ImpState;
  readonly memoryMib: number;
  readonly maxMemoryMib: number;
  readonly diskBytes: number;
  readonly countSessions: () => Promise<number | undefined>;
  readonly readBootStatus: () => Promise<BootStatus>;
}

interface HostImps {
  readonly listImps: () => Promise<readonly HostImp[]>;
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

type HugePagePool = NonNullable<SystemInfo['host']>['hugePool'];

interface Hardware {
  readonly readKernel: () => string;
  readonly readCpuInfo: () => string | Promise<string>;
  readonly hugePages: {
    readonly readPool: () => HugePagePool;
    readonly readPoolAsync?: () => Promise<HugePagePool>;
  } | null;
}

export interface HardwareSources {
  readonly isHugePages: boolean;
  readonly host: Hardware;

  // the model in the text of /proc/cpuinfo, and a word for an unknown one when the text names none
  readonly parseCpuModel: (cpuInfo: string) => string;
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
  readonly readKsmStats: (() => KsmStats | null | Promise<KsmStats | null>) | null;
  readonly hardware: HardwareSources;
  readonly findDefaultImage: () => Promise<{ readonly name: string } | undefined>;
  readonly checkArtifactFiles: () => Promise<NonNullable<SystemInfo['artifacts']>>;
  readonly isEgressEnforced: () => boolean;
}

interface CleanUpEnd {
  // the report, as its operation stores it
  readonly result: unknown;
}

interface UpkeepWork {
  // Stores the operation once the caller's rights hold, and waits for its end.
  readonly cleanUp: (ask: CleanUpAsk, call: HostCall) => Promise<CleanUpEnd | Refused>;
  readonly writeDatabaseCopy: (name: string) => Promise<DatabaseCopyFile | Refused>;
}

interface Share {
  readonly name: string;
  readonly read: () => Promise<object>;
}

interface Shares {
  // what each share that answered in time gave
  readonly values: readonly object[];

  // the names of the other shares
  readonly missing: string[];
}

export type ReadShares = (shares: readonly Share[]) => Promise<Shares>;

export interface HostInfoDeps {
  readonly facts: HostFacts;
  readonly parts: readonly ApiPart[];
  readonly readShares: ReadShares;

  // throws when the answer takes too long, and names whose answer it is
  readonly requireAnswer: <T>(name: string, read: () => Promise<T>) => Promise<T>;
}

export interface HostUpkeepDeps extends HostInfoDeps {
  readonly clock: Pick<Clock, 'now'>;
  readonly listParked: () => readonly { readonly id: string }[];
  readonly work: UpkeepWork;
  readonly readFit: (input: FitInput, live: LiveCredential) => Promise<Fit | Refused>;
  readonly begin: (
    startedBy: Principal['id'],
    work: () => Promise<CleanUpEnd | Refused>,
  ) => Promise<Begun<CleanUpEnd> | Refused>;
}
