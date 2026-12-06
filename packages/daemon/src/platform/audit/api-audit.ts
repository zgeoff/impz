import { parseImpRef } from '@impz/api';
import type { ApiCall } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { listApiCalls, writeApiCall } from '../db/list-api-calls';
import { readImpByName } from '../db/list-imps';
import type { AuditedImpRef } from '../db/list-visible-rows';
import type { ImpDatabase } from '../db/open-database';
import { toApiActor } from '../principal/to-api-actor';
import type { AuditActor } from '../principal/types';
import { getImpdLogger } from '../process/get-impd-logger';

const IMP_NAMESPACES: ReadonlySet<string> = new Set([
  'imps',
  'checkpoints',
  'backups',
  'sessions',
  'grants',
  'files',
  'moves',
  'services',
  'leases',
]);

// a network procedure names the network in `network` or `name`, and its imp in `name` only when it
// joins or leaves one
const NETWORK_IMP_PROCEDURES: ReadonlySet<string> = new Set([
  'networks.join',
  'networks.leave',
  'networks.warnings',
]);

export interface AuditedCall {
  readonly procedure: string;
  readonly actor: AuditActor;
  readonly impName: string | null;

  // the imp as it stood before the call, so a destroy still records its ID; null when the name had
  // no imp then; left out, the audit looks the imp up by name when it writes
  readonly imp?: { readonly id: string; readonly project: string | null } | null | undefined;
  readonly startedAt: number;

  readonly detail?: string | null;
}

export interface ApiAudit {
  readonly record: (call: AuditedCall, failure: unknown) => void;
  readonly listCalls: (
    impName: string | null,
    limit: number,
    isVisible: ((imp: AuditedImpRef) => boolean) | null,
  ) => Promise<ApiCall[]>;
}

interface ApiAuditDeps {
  readonly db: ImpDatabase;
  readonly now: () => number;
  readonly readErrorCode: (failure: unknown) => string;
}

export function createApiAudit(deps: ApiAuditDeps): ApiAudit {
  return {
    record: (call, failure) => {
      void writeCall(deps, call, failure);
    },
    listCalls: (impName, limit, isVisible) => listApiCalls(deps.db, impName, limit, isVisible),
  };
}

export function findImpName(procedure: string, input: unknown, output: unknown): string | null {
  const namespace = procedure.split('.')[0] ?? '';

  if (procedure === 'images.add' || procedure === 'images.addStream') {
    return findField(input, 'imp');
  }

  if (!IMP_NAMESPACES.has(namespace) && !NETWORK_IMP_PROCEDURES.has(procedure)) {
    return null;
  }

  return findField(input, 'name') ?? findField(output, 'name');
}

// An imp is recorded as `project/name`, or its plain name with no project, whatever reference the
// call named it by. A reference to no imp records its name, and an ID of no imp records none.
export function buildAuditedImpName(
  referenced: string | null,
  imp: Readonly<{ name: string; project: string | null }> | null | undefined,
): string | null {
  if (imp !== null && imp !== undefined) {
    return imp.project === null ? imp.name : `${imp.project}/${imp.name}`;
  }

  return referenced !== null && parseImpRef(referenced)?.kind === 'id' ? null : referenced;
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
    const imp = await readAuditedImp(deps.db, call);

    await writeApiCall(deps.db, {
      at: new Date(now),
      procedure: call.procedure,
      actor: toApiActor(call.actor.kind),
      actorName: call.actor.display,
      impName: call.impName,
      impId: imp?.id ?? null,
      impProject: imp?.project ?? null,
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

function readAuditedImp(
  db: ImpDatabase,
  call: AuditedCall,
): Promise<{ readonly id: string; readonly project: string | null } | undefined> {
  if (call.imp !== undefined) {
    return Promise.resolve(call.imp ?? undefined);
  }

  if (call.impName === null) {
    return Promise.resolve(undefined);
  }

  return readImpByName(db, call.impName);
}
