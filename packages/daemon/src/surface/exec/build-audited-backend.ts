import type { ExecBackend } from '../../imps/exec/exec-session';
import { withAuditedOpen } from '../../platform/audit/api-audit';
import type { ApiAudit } from '../../platform/audit/api-audit';
import type { ImpEventLog } from '../../platform/db/create-imp-event-log';
import { toApiActor } from '../../platform/principal/to-api-actor';
import type { AuditActor } from '../../platform/principal/types';
import type { AgentFeature } from '../../vm/agent-client/build-agent-outdated-error';
import type { AgentExecRequest } from '../../vm/agent-client/exec-stream';

interface BuildAuditedBackendOptions {
  readonly backend: ExecBackend;
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly actor: AuditActor;
  readonly events: Pick<ImpEventLog, 'write'>;
  readonly now: () => number;
}

export function buildAuditedBackend(options: BuildAuditedBackendOptions): ExecBackend {
  const backend = options.backend;
  const audit = options.audit;
  const actor = options.actor;
  const events = options.events;
  const now = options.now;

  const buildCall = (procedure: string, name: string) => ({
    procedure,
    actor,
    impName: name,
    startedAt: now(),
  });

  return {
    openExec: async (name, request, feature) => {
      const procedure = readProcedure(request, feature);

      const stream = await withAuditedOpen(audit, buildCall(procedure, name), () =>
        backend.openExec(name, request, feature),
      );

      if (request.outer === true) {
        void events.write(
          {
            ev: 'AgentExec',
            impId: stream.impId,
            name,
            actor: toApiActor(actor.kind),
            actorName: actor.display,
            tty: request.tty,
            command: request.argv[0] ?? '',
          },
          now(),
        );
      }

      return stream;
    },
    openAttach: (name, request) =>
      withAuditedOpen(audit, buildCall('attach', name), () => backend.openAttach(name, request)),
    recordActivity: (name) => backend.recordActivity(name),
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
