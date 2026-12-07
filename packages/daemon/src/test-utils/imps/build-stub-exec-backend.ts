import type { ExecBackend, OpenedExec } from '../../imps/exec/exec-session';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { buildInvalidStateError } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import type { AgentFeature } from '../../vm/agent-client/build-agent-outdated-error';
import type {
  AgentAttachRequest,
  AgentExecRequest,
  ExecStream,
} from '../../vm/agent-client/exec-stream';

type StubOpen =
  | {
      readonly kind: 'exec';
      readonly name: string;
      readonly request: AgentExecRequest;
      readonly feature: AgentFeature | undefined;
      readonly target?: Readonly<ImpTarget>;
    }
  | {
      readonly kind: 'attach';
      readonly name: string;
      readonly request: AgentAttachRequest;
      readonly target?: Readonly<ImpTarget>;
    };

interface StubExecBackendOptions {
  readonly exec?: ExecStream | Error;
  readonly attach?: ExecStream | Error;
}

export function buildStubExecBackend(options: StubExecBackendOptions = {}) {
  const opens: StubOpen[] = [];
  const activity: string[] = [];

  const backend: ExecBackend = {
    openExec: (name, request, feature, target) => {
      opens.push({ kind: 'exec', name, request, feature, ...(target !== undefined && { target }) });

      return openOutcome(options.exec).then((stream): OpenedExec => ({
        ...stream,
        impId: `imp-${name}`,
        name,
      }));
    },
    openAttach: (name, request, target) => {
      opens.push({ kind: 'attach', name, request, ...(target !== undefined && { target }) });

      return openOutcome(options.attach).then((stream): OpenedExec => ({
        ...stream,
        impId: `imp-${name}`,
        name,
      }));
    },
    recordActivity: (name) => {
      activity.push(name);

      return Promise.resolve();
    },
  };

  return { backend, opens, activity };
}

function openOutcome(outcome: ExecStream | Error | undefined): Promise<ExecStream> {
  // the refusal a stopped imp's attach gets with no cold boots on record; the real service
  // boots a stopped imp for an exec, so there this stands for any typed refusal
  if (outcome === undefined) {
    const refused = buildInvalidStateError('stopped', ['running'], 'attach without a wake to');

    return Promise.reject(
      new ImpdError('INVALID_STATE', {
        status: refused.status,
        message: refused.message,
        data: { state: 'stopped', allowed: ['running'], coldBoots: [] },
      }),
    );
  }

  return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);
}
