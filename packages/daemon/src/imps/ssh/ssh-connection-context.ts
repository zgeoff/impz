import type { ImpRecord } from '../../platform/db/list-imps';
import type { AuditActor } from '../../platform/principal/types';
import type { AgentFeature } from '../../vm/agent-client/build-agent-outdated-error';
import type { AgentExecRequest, ExecStream } from '../../vm/agent-client/exec-stream';
import type { ImpRuntime } from '../imps/imp-runtime';
import type { AgentForwarding } from './agent-forwarding';

// the imp a login resolved to, which every call of the connection acts on by its ID
export type SshImp = Readonly<Pick<ImpRecord, 'id' | 'project' | 'name'>>;

export interface SshBackend extends Pick<
  ImpRuntime,
  'requireRunning' | 'tracker' | 'openDial' | 'openListener' | 'openAccept' | 'recordActivity'
> {
  readonly readImp: (reference: string) => Promise<ImpRecord | undefined>;
  readonly openExec: (
    reference: string,
    request: AgentExecRequest,
    feature: AgentFeature | undefined,
    actor: AuditActor,
  ) => Promise<ExecStream>;
}

export interface SshConnectionContext {
  readonly imp: SshImp;
  readonly actor: AuditActor;
  readonly backend: SshBackend;
  readonly awake: Promise<void>;
  readonly sshEnv: readonly string[];
  readonly agent: AgentForwarding;
}
