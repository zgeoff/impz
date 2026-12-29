import type { ImpRef } from '@impz/api';
import type { BackgroundWork } from '@zgeoff/std';
import type { AuditActor, Principal } from '../../platform/caller/types';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { AuthorizedKey } from '../../platform/ssh/authorized-keys';
import type { AgentFeature } from '../../vm/agent-client/build-agent-outdated-error';
import type { DialStream, DialTarget } from '../../vm/agent-client/dial-stream';
import type { AgentExecRequest, ExecStream } from '../../vm/agent-client/exec-stream';
import type { GuestListener, ListenSpec } from '../../vm/agent-client/open-listener';
import type { AgentForwarding } from './agent-forwarding';

// the imp a login resolved to, which every call of the connection acts on by its ID
export type SshImp = Readonly<Pick<ImpRecord, 'id' | 'project' | 'name'>>;

interface ExecCaller {
  readonly signal?: AbortSignal;
  readonly actor: AuditActor;
  readonly caller?: Readonly<Principal>;
}

interface CheckedExecCaller extends ExecCaller {
  // the open runs it first, inside the audit, so a refused open leaves its row
  readonly requireAccess: () => Promise<void>;
}

export interface SshAccess {
  readonly readLoginKey: (
    blob: Buffer,
  ) => { readonly key: AuthorizedKey; readonly principal: Principal } | null;
  readonly couldReach: (principal: Principal, user: string, ref: ImpRef, nowMs: number) => boolean;
  readonly canExec: (principal: Principal, imp: ImpRecord, nowMs: number) => boolean;
  readonly readRevocation: (id: string) => AbortSignal | null;
}

export interface SshBackend {
  readonly readImp: (reference: string) => Promise<ImpRecord | undefined>;
  readonly openGuest: (
    target: Readonly<ImpTarget>,
    options?: Readonly<{
      countAs: 'ssh' | null;
      mode: 'wake';
      signal?: AbortSignal;
    }>,
  ) => Promise<{
    readonly imp: { readonly vmId: string | null };
    readonly wokeMs: number | null;
  }>;
  readonly openDial: (
    name: string,
    target: DialTarget,
    kind: 'ssh',
    imp?: Readonly<ImpTarget>,
  ) => Promise<DialStream>;
  readonly openListener: (
    name: string,
    spec: ListenSpec,
    kind: null,
    imp?: Readonly<ImpTarget>,
  ) => Promise<GuestListener>;
  readonly openAccept: (
    imp: Readonly<ImpTarget>,
    listener: string,
    connection: number,
    kind: 'ssh',
  ) => Promise<DialStream>;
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
  readonly waitForProgramWake: () => Promise<void>;
  readonly sshEnv: readonly string[];
  readonly agent: AgentForwarding;
}
