import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { AgentFeature } from '../agent-client/build-agent-outdated-error';
import type { AgentAttachRequest, AgentExecRequest, ExecStream } from '../agent-client/exec-stream';
import type { AgentDial } from '../imps-contract/agent-dial';
import type { ImpPaths } from '../storage/build-imp-paths';

export interface ProgramRuntime {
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

export interface OpenedExec extends ExecStream {
  readonly impId: string;
  readonly name: string;
}

export interface ExecBackend {
  readonly openExec: (
    name: string,
    request: AgentExecRequest,
    feature?: AgentFeature,
    target?: Readonly<ImpTarget>,
  ) => Promise<OpenedExec>;
  readonly openAttach: (
    name: string,
    request: AgentAttachRequest,
    target?: Readonly<ImpTarget>,
  ) => Promise<OpenedExec>;
}

export type ProgramStart =
  | { readonly kind: 'attach'; readonly request: AgentAttachRequest }
  | {
      readonly kind: 'program' | 'session' | 'copy' | 'agent';
      readonly request: AgentExecRequest;
      readonly feature: AgentFeature | undefined;
    };

interface GuestProgram {
  readonly target: ImpTarget;
  readonly start: ProgramStart;
  readonly wakes: boolean;
  readonly needsSetUp: boolean;
}

export type OpenProgram = (request: GuestProgram) => Promise<OpenedExec>;
