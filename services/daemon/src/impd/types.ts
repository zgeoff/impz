import type { Clock } from '@zgeoff/std';
import type { ApiPart } from '../api/types';
import type { Config } from '../config';
import type { StopPart } from '../core/life/stop/types';
import type { TailscaleStatus } from '../host-net/net/tailscale-status';
import type { ImpTarget } from '../platform/db/read-imp-by-target';
import type { ProxyIngress } from '../platform/http/proxy/types';
import type { CommandRunner } from '../platform/process/command-runner';
import type { TickerTimer } from '../platform/process/ticker';
import type { ApiAudit } from '../services/access/audit/api-audit';
import type { AccessTables } from '../services/access/storage/types';
import type { AgentFeature } from '../vm/agent-client/build-agent-outdated-error';
import type { ExecBackend, ProgramRuntime } from '../vm/guest-channels/types';
import type { AgentDial } from '../vm/imps-contract/agent-dial';
import type { createWakeProxy } from './create-parts';

export interface CommandDrivers {
  readonly programRuntime: ProgramRuntime;
  readonly sendToAgent: <T>(
    target: Readonly<ImpTarget>,
    send: (dial: AgentDial) => Promise<T>,
    feature: AgentFeature,
  ) => Promise<T>;
  readonly agent?: Partial<ExecBackend> | undefined;
  readonly createAudit?: ((access: AccessTables) => ApiAudit) | undefined;
  readonly now?: (() => number) | undefined;
}

export interface HttpsAssembly {
  readonly config: Pick<Config, 'https' | 'dataDir' | 'tailscaleEnabled'>;
  readonly readTailscale: () => Promise<TailscaleStatus>;
  readonly clock: Pick<Clock, 'now' | 'sleep'>;
  readonly fetch: typeof fetch;
  readonly runCommand: CommandRunner;
  readonly tickerTimer?: TickerTimer;
  readonly proxy: ProxyIngress;
  readonly wakeRequests: ReturnType<typeof createWakeProxy>;
}

export interface Part extends ApiPart, StopPart {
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
