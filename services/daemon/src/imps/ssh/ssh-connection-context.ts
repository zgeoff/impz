import type { BackgroundWork } from '@zgeoff/std';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { AuditActor, Principal } from '../../platform/principal/types';
import type { AgentFeature } from '../../vm/agent-client/build-agent-outdated-error';
import type { AgentExecRequest, ExecStream } from '../../vm/agent-client/exec-stream';
import type { ImpRuntime } from '../imps/imp-runtime';
import type { AgentForwarding } from './agent-forwarding';

// the imp a login resolved to, which every call of the connection acts on by its ID
export type SshImp = Readonly<Pick<ImpRecord, 'id' | 'project' | 'name'>>;

interface ExecCaller {
  readonly actor: AuditActor;
  readonly caller?: Readonly<Principal>;
}

interface CheckedExecCaller extends ExecCaller {
  // the open runs it first, inside the audit, so a refused open leaves its row
  readonly requireAccess: () => Promise<void>;
}

export interface SshBackend extends Pick<
  ImpRuntime,
  'requireRunning' | 'tracker' | 'openDial' | 'openListener' | 'openAccept' | 'recordActivity'
> {
  readonly readImp: (reference: string) => Promise<ImpRecord | undefined>;
  readonly openExec: (
    reference: string,
    request: AgentExecRequest,
    feature: AgentFeature | undefined,
    who: CheckedExecCaller,
  ) => Promise<ExecStream>;
}

// One login's backend. Each open and wake first checks that the login may still exec in the imp, as
// the imp's record stands now.
export interface SshConnectionBackend extends Omit<SshBackend, 'openExec'> {
  readonly openExec: (
    reference: string,
    request: AgentExecRequest,
    feature: AgentFeature | undefined,
    who: ExecCaller,
  ) => Promise<ExecStream>;
  readonly requireAccess: () => Promise<void>;
  readonly refuseGuestClient: (listenerID: string, id: number) => Promise<void>;
}

export interface SshConnectionContext {
  readonly imp: SshImp;
  readonly actor: AuditActor;

  // the principal that logged in, whose credential each exec checks is still live
  readonly caller?: Readonly<Principal>;
  readonly backend: SshConnectionBackend;
  readonly background: Pick<BackgroundWork, 'run'>;
  readonly awake: Promise<void>;
  readonly sshEnv: readonly string[];
  readonly agent: AgentForwarding;
}
