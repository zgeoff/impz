import { ignoreRejection } from '@zgeoff/std';
import { toApiActor } from '../../platform/caller/to-api-actor';
import type { AuditActor, Principal } from '../../platform/caller/types';
import type { ImpEventLog } from '../../platform/db/create-imp-event-log';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { ApiAudit } from '../../services/access/audit/api-audit';
import type { withAuditedImpOpen } from '../../services/access/audit/with-audited-imp-open';
import type { AgentFeature } from '../../vm/agent-client/build-agent-outdated-error';
import type { AgentExecRequest } from '../../vm/agent-client/exec-stream';
import type { ExecBackend } from '../../vm/guest-channels/types';

interface BuildAuditedBackendOptions {
  readonly backend: ExecBackend;
  readonly recordOpen: typeof withAuditedImpOpen;
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly readImp: (name: string) => Promise<ImpRecord | undefined>;
  readonly actor: AuditActor;

  // the principal behind the call, which each open checks is still live
  readonly caller?: Readonly<Principal>;
  readonly events: Pick<ImpEventLog, 'write'>;
  readonly now: () => number;
}

export function buildAuditedBackend(options: BuildAuditedBackendOptions): ExecBackend {
  const backend = options.backend;
  const audit = options.audit;
  const actor = options.actor;
  const events = options.events;
  const caller = options.caller === undefined ? {} : { caller: options.caller };
  const now = options.now;
  const recordOpen = options.recordOpen;
  const auditDeps = { audit, readImp: options.readImp, now };

  return {
    openExec: async (name, request, feature, named) => {
      const procedure = readProcedure(request, feature);

      const stream = await recordOpen(auditDeps, { procedure, actor, name, ...caller }, (target) =>
        backend.openExec(name, request, feature, bindTarget(target, name, named?.signal)),
      );

      if (request.outer === true) {
        ignoreRejection(
          events.write(
            {
              ev: 'AgentExec',
              impId: stream.impId,
              name: stream.name,
              actor: toApiActor(actor.kind),
              actorName: actor.display,
              tty: request.tty,
              command: request.argv[0] ?? '',
            },
            now(),
          ),
          'the event log logs a failed write',
        );
      }

      return stream;
    },
    openAttach: (name, request, named) =>
      recordOpen(auditDeps, { procedure: 'attach', actor, name, ...caller }, (target) =>
        backend.openAttach(name, request, bindTarget(target, name, named?.signal)),
      ),
  };
}

function readProcedure(request: AgentExecRequest, feature: AgentFeature | undefined): string {
  if (request.outer === true) {
    return 'exec-agent';
  }

  if (feature === 'cp') {
    return 'cp';
  }

  return request.tty ? 'console' : 'exec';
}

function bindTarget(
  target: Readonly<ImpTarget>,
  reference: string,
  signal: AbortSignal | undefined,
): ImpTarget {
  const named = target.kind === 'resolved' ? { ...target, reference } : target;

  return signal === undefined ? named : { ...named, signal };
}
