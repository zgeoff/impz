import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { ExecStream } from '../agent-client/exec-stream';
import type { AgentDial } from '../imps-contract/agent-dial';
import type { ImpPaths } from '../storage/build-imp-paths';
import type { ExecBackend } from './exec-session';

interface ProgramRuntime {
  readonly openGuest: (
    target: Readonly<ImpTarget>,
    options: Readonly<{ countAs: 'exec'; mode: 'wake' | 'wait'; signal?: AbortSignal }>,
  ) => Promise<{ readonly imp: ImpRecord; readonly end: () => void }>;
  readonly withImp: <Result>(
    target: ImpTarget,
    work: (imp: ImpRecord) => Promise<Result>,
    options: Readonly<{ signal?: AbortSignal }>,
  ) => Promise<Result>;
  readonly dial: (imp: ImpRecord) => AgentDial;
  readonly findPaths: (id: string) => ImpPaths;
  readonly tapSession: (imp: ImpRecord, stream: ExecStream) => void;
}

export type CreateProgramBackend = (runtime: ProgramRuntime) => ExecBackend;
