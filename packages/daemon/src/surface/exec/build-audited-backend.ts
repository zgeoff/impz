import type { ExecBackend } from '../../imps/exec/exec-session';
import { toAuditedImp, withAuditedOpen } from '../../platform/audit/api-audit';
import type { ApiAudit } from '../../platform/audit/api-audit';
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

  // read before the open, which refuses any other imp than the one the call records
  const readCall = async (procedure: string, name: string) => {
    const startedAt = now();

    const imp = await options.readImp(name);

    return { call: { procedure, actor, imp: toAuditedImp(name, imp), startedAt }, imp };
  };

  return {
    openExec: async (name, request, feature) => {
      const procedure = readProcedure(request, feature);

      const read = await readCall(procedure, name);

      const stream = await withAuditedOpen(audit, read.call, () =>
        backend.openExec(name, request, feature, { impId: read.imp?.id ?? null }),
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
    openAttach: async (name, request) => {
      const read = await readCall('attach', name);

      return withAuditedOpen(audit, read.call, () =>
        backend.openAttach(name, request, { impId: read.imp?.id ?? null }),
      );
    },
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
