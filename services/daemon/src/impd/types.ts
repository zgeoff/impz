import type { TryResult } from '@impz/shared/limits/keyed-mutex';
import type { Clock } from '@zgeoff/std';
import type { ApiPart } from '../api/types';
import type { Config } from '../config';
import type { HeldCaptureRequest } from '../core/capture/create-held-capture';
import type { VmDriver } from '../core/drivers/vm/types';
import type { Files } from '../core/files/types';
import type { StartHooks } from '../core/life/hooks/types';
import type { SleepAttempts } from '../core/life/sleep/create-sleep-attempts';
import type { StopHooks, StopPart } from '../core/life/stop/types';
import type { Refused } from '../core/tables/refused';
import type { HeldRecord } from '../core/turns/types';
import type { OpenImpGuest } from '../core/uses/create-guest-opener';
import type { CheckedTarget } from '../core/write-imp/ask';
import type { ImpRecord } from '../platform/db/list-imps';
import type { CommandRunner } from '../platform/process/command-runner';
import type { TickerTimer } from '../platform/process/ticker';
import type { ApiAudit } from '../services/access/audit/api-audit';
import type { TailscaleStatus } from '../services/access/auth/tailscale-status';
import type { AccessTables } from '../services/access/storage/types';
import type { ExecBackend } from '../services/programs/types';
import type { ImpPaths } from '../vm/storage/build-imp-paths';
import type { assembleTelemetry } from './assemble-telemetry';
import type { buildWatchdogDrivers } from './build-watchdog-drivers';
import type { GuestServiceDeps, HostSelf, createWakeProxy } from './create-parts';

// opens the guest of any imp, and finds the files that say what its agent can do
export interface GuestRuntime {
  readonly openGuest: OpenImpGuest;
  readonly findPaths: (id: string) => ImpPaths;
}

interface ProgramRuntime extends GuestRuntime {
  // runs the work on the imp's turn
  readonly withImp: <Result>(
    target: CheckedTarget,
    work: (imp: ImpRecord) => Promise<Result>,
    options: Readonly<{ signal?: AbortSignal }>,
  ) => Promise<Result>;
}

export interface CommandDrivers {
  readonly programRuntime: ProgramRuntime;
  readonly agent?: Partial<ExecBackend> | undefined;
  readonly createAudit?: ((access: AccessTables) => ApiAudit) | undefined;
  readonly now?: (() => number) | undefined;
}

export interface GuestServiceDrivers {
  readonly runtime: GuestRuntime;
  readonly readLegacyServices: GuestServiceDeps['readLegacyServices'];
  readonly clock: GuestServiceDeps['clock'];
}

export interface HttpsAssembly {
  readonly config: Pick<Config, 'https' | 'dataDir' | 'tailscaleEnabled'>;
  readonly readTailscale: () => Promise<TailscaleStatus>;
  readonly clock: Pick<Clock, 'now' | 'sleep'>;
  readonly fetch: typeof fetch;
  readonly runCommand: CommandRunner;
  readonly tickerTimer?: TickerTimer;
}

export interface TailnetNamesAssembly {
  readonly config: Pick<Config, 'tailnetNames' | 'dataDir' | 'subnet' | 'portBase'>;
  readonly hostID: string;
  readonly readTailscale: () => Promise<TailscaleStatus>;
  readonly clock: Pick<Clock, 'now' | 'schedule'>;
  readonly fetch: typeof fetch;
  readonly runCommand: CommandRunner;
}

export interface MovesAssembly {
  readonly readSelf: () => HostSelf;
  readonly testCidr: string | null;
  readonly clock: Pick<Clock, 'now' | 'schedule' | 'sleep'>;
}

export interface WakeProxyAssembly extends Omit<Parameters<typeof createWakeProxy>[0], 'imps'> {
  readonly openGuest: Parameters<typeof createWakeProxy>[0]['imps']['openGuest'];
}

export interface IdleSleepAssembly {
  readonly settings: Pick<Config, 'idleTimeoutS' | 'idleCpuPercent'>;
  readonly trySleep: SleepAttempts['trySleep'];
  readonly readParked: (id: string) => Refused | null;
}

export interface WatchdogRuntime {
  readonly probeAgent: VmDriver['probeAgent'];
  readonly isImpBusy: (id: string) => boolean;
  readonly readRebootReason: () => string | null;
  readonly tryWithImp: <T>(
    id: string,
    work: (imp: HeldRecord | undefined) => Promise<T>,
  ) => Promise<TryResult<T>>;
  readonly startRestart: (imp: HeldRecord) => Promise<void>;
}

// each is ready only after the parts are registered, so the watchdog reads it at its first use
export interface WatchdogPorts {
  readonly now: () => number;
  readonly readRuntime: () => WatchdogRuntime;
  readonly readFiles: () => Pick<Files, 'listFiles'>;

  // the capture returns the ID of the saved memory
  readonly readCapture: () => (imp: HeldRecord, request: HeldCaptureRequest) => Promise<string>;
}

export interface WatchdogAssembly extends ReturnType<typeof buildWatchdogDrivers> {
  readonly settings: Pick<Config, 'watchdogTimeoutS' | 'watchdogAction'>;
  readonly now: () => number;
}

export type TelemetryAssembly = Parameters<typeof assembleTelemetry>[0]['telemetry'];

// undefined where nothing runs a guest, so nothing is put to sleep, watched or named
export interface GuestAssemblies {
  readonly idleSleep: IdleSleepAssembly | undefined;
  readonly watchdog: WatchdogAssembly | undefined;
  readonly tailnetNames: TailnetNamesAssembly | undefined;
}

export interface PartTurns {
  readonly withImp: <T>(
    target: CheckedTarget,
    work: (held: HeldRecord) => Promise<T>,
  ) => Promise<T>;
  readonly requireRunningImp: (imp: HeldRecord) => Promise<HeldRecord>;
}

export interface Part extends ApiPart, Omit<StopPart, 'hooks'> {
  readonly hooks?: Partial<StopHooks> & StartHooks;
  readonly beforeImps?: () => Promise<void>;
  readonly afterImps?: () => Promise<void>;
  readonly open?: () => Promise<(() => Promise<void>) | undefined>;
  readonly loops?: readonly {
    readonly name: string;
    readonly everyMs: number;
    readonly run: () => Promise<void>;
  }[];
}

export interface ImpdShutdown {
  readonly signal: AbortSignal;
  readonly sleepImps: boolean;
}
