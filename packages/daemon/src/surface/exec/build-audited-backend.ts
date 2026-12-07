import type { ExecBackend } from '../../imps/exec/exec-session';
import type { ApiAudit } from '../../platform/audit/api-audit';
import { withAuditedImpOpen } from '../../platform/audit/with-audited-imp-open';
import type { ImpEventLog } from '../../platform/db/create-imp-event-log';
import type { ImpRecord } from '../../platform/db/list-imps';
import { toApiActor } from '../../platform/principal/to-api-actor';
import type { AuditActor } from '../../platform/principal/types';
import type { AgentFeature } from '../../vm/agent-client/build-agent-outdated-error';
import type { AgentExecRequest } from '../../vm/agent-client/exec-stream';

interface BuildAuditedBackendOptions {
  readonly backend: ExecBackend;
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly readImp: (name: string) => Promise<ImpRecord | undefined>;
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
  const auditDeps = { audit, readImp: options.readImp, now };

  return {
    openExec: async (name, request, feature) => {
      const procedure = readProcedure(request, feature);

      const stream = await withAuditedImpOpen(auditDeps, { procedure, actor, name }, (target) =>
        backend.openExec(name, request, feature, target),
      );

      if (request.outer === true) {
        void events.write(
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
        );
      }

      return stream;
    },
    openAttach: (name, request) =>
      withAuditedImpOpen(auditDeps, { procedure: 'attach', actor, name }, (target) =>
        backend.openAttach(name, request, target),
      ),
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
