import { callerContract, collectProcedureAccess, parseImpRef } from '@impz/api';
import type { ApiCall, CallerAccess, ImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { BackgroundWork } from '@zgeoff/std';
import { match } from 'ts-pattern';
import { toApiActor } from '../../../platform/caller/to-api-actor';
import type { AuditActor } from '../../../platform/caller/types';
import type { ImpRecord } from '../../../platform/db/list-imps';
import type { AuditedImpRef } from '../../../platform/db/list-visible-rows';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { listApiCalls, writeApiCall } from '../storage/list-api-calls';

const AUDIT_TARGETS = new Map(
  collectProcedureAccess(callerContract).map((item) => {
    const path = item.path;
    const access = item.access;

    if (path === 'imps.create' || path === 'imps.fork' || path === 'backups.restore') {
      return [path, 'name'] as const;
    }

    if (access?.on === 'image' && access.held !== true) {
      return [path, 'imp'] as const;
    }

    return [
      path,
      access?.on === 'imp' || access?.on === 'grant' ? access.fields[0] : undefined,
    ] as const;
  }),
);

// The imp a call touched, as the caller resolved it before the call ran, so a destroy still records
// the imp it removed. A reference to no imp has no ID.
export interface AuditedImp {
  readonly id: string | null;
  readonly project: string | null;
  readonly name: string;
}

export interface AuditedCall {
  readonly procedure: string;
  readonly actor: AuditActor;
  readonly imp: AuditedImp | null;
  readonly startedAt: number;

  readonly detail?: string | null;
}

export interface ApiAudit {
  readonly record: (call: AuditedCall, failure: unknown) => void;
  readonly listCalls: (
    imp: Readonly<ImpRef> | null,
    limit: number,
    isVisible: ((imp: AuditedImpRef) => boolean) | null,
  ) => Promise<ApiCall[]>;
}

interface ApiAuditDeps {
  readonly background: Pick<BackgroundWork, 'run'>;
  readonly db: ImpDatabase;
  readonly now: () => number;
  readonly readErrorCode: (failure: unknown) => string;
}

export function createApiAudit(deps: ApiAuditDeps): ApiAudit {
  return {
    record: (call, failure) => {
      deps.background.run('record an API call', () => writeCall(deps, call, failure));
    },
    listCalls: (imp, limit, isVisible) => listApiCalls(deps.db, imp, limit, isVisible),
  };
}

export function findImpName(
  procedure: string,
  input: unknown,
  access?: CallerAccess | null,
): string | null {
  const field =
    (access?.on === 'imp' || access?.on === 'grant') &&
    procedure !== 'imps.fork' &&
    procedure !== 'imps.create'
      ? access.fields[0]
      : AUDIT_TARGETS.get(procedure);

  return field === undefined ? null : findField(input, field);
}

// The imp a reference names: the record it resolved to before the call, or else the project and
// name the reference spells. An ID that resolved to no imp names none.
export function toAuditedImp(
  reference: string | null,
  record: Readonly<Pick<ImpRecord, 'id' | 'project' | 'name'>> | undefined,
): AuditedImp | null {
  if (record !== undefined) {
    return { id: record.id, project: record.project, name: record.name };
  }

  if (reference === null) {
    return null;
  }

  const ref = parseImpRef(reference);

  if (ref === null) {
    return { id: null, project: null, name: reference };
  }

  return match(ref)
    .with({ kind: 'id' }, () => null)
    .with({ kind: 'name' }, (named) => ({ id: null, project: named.project, name: named.name }))
    .exhaustive();
}

function findField(value: unknown, key: string): string | null {
  if (typeof value !== 'object' || value === null || !(key in value)) {
    return null;
  }

  const field: unknown = Reflect.get(value, key);

  return typeof field === 'string' ? field : null;
}

export async function withAuditedOpen<T>(
  audit: Pick<ApiAudit, 'record'>,
  call: AuditedCall,
  open: () => Promise<T>,
): Promise<T> {
  try {
    const opened = await open();

    audit.record(call, null);

    return opened;
  } catch (error) {
    audit.record(call, error);
    throw error;
  }
}

async function writeCall(deps: ApiAuditDeps, call: AuditedCall, failure: unknown): Promise<void> {
  const now = deps.now();

  try {
    await writeApiCall(deps.db, {
      at: new Date(now),
      procedure: call.procedure,
      actor: toApiActor(call.actor.kind),
      actorName: call.actor.display,
      impName: call.imp?.name ?? null,
      impId: call.imp?.id ?? null,
      impProject: call.imp?.project ?? null,
      outcome: failure === null ? 'ok' : deps.readErrorCode(failure),
      durationMs: Math.max(0, Math.round(now - call.startedAt)),
      detail: call.detail ?? null,
    });
  } catch (error) {
    getImpdLogger('audit').warning('{procedure}: {error}', {
      procedure: call.procedure,
      error: getErrorMessage(error),
    });
  }
}
