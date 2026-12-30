import type { ApiPart } from '../api/types';
import type { StopPart } from '../core/life/stop/types';
import type { ImpTarget } from '../platform/db/read-imp-by-target';
import type { ApiAudit } from '../services/access/audit/api-audit';
import type { AccessTables } from '../services/access/storage/types';
import type { AgentFeature } from '../vm/agent-client/build-agent-outdated-error';
import type { ExecBackend, ProgramRuntime } from '../vm/guest-channels/types';
import type { AgentDial } from '../vm/imps-contract/agent-dial';

export interface CommandDrivers {
  readonly programRuntime: Omit<ProgramRuntime, 'tapSession'>;
  readonly sendToAgent: <T>(
    target: Readonly<ImpTarget>,
    send: (dial: AgentDial) => Promise<T>,
    feature: AgentFeature,
  ) => Promise<T>;
  readonly agent?: Partial<ExecBackend> | undefined;
  readonly createAudit?: ((access: AccessTables) => ApiAudit) | undefined;
  readonly now?: (() => number) | undefined;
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
