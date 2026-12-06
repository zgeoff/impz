import type { ExecBackend, OpenedExec } from '../../imps/exec/exec-session';
import { toAuditedImp, withAuditedOpen } from '../../platform/audit/api-audit';
import type { ApiAudit } from '../../platform/audit/api-audit';
import type { ImpEventLog } from '../../platform/db/create-imp-event-log';
import type { ImpRecord } from '../../platform/db/list-imps';
import { buildIdChangedError } from '../../platform/errors/build-not-found-error';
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

  // read before the open, so the call records the imp the name held when it ran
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
        requireSameImp(read, name, backend.openExec(name, request, feature)),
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
        requireSameImp(read, name, backend.openAttach(name, request)),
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

// The open reads the name again, so the stream can come from another imp than the one the call
// records. That stream is closed and the call fails, so no row names an imp the session did not
// run on.
async function requireSameImp(
  read: Readonly<{ imp: ImpRecord | undefined }>,
  name: string,
  opening: Promise<OpenedExec>,
): Promise<OpenedExec> {
  const stream = await opening;

  if (read.imp?.id === stream.impId) {
    return stream;
  }

  stream.close();
  throw buildIdChangedError(name, read.imp?.id ?? 'none');
}
