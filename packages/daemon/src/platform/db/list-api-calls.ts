import { formatImpRef } from '@impz/api';
import type { ApiActor, ApiCall } from '@impz/api';
import type { Selectable } from 'kysely';
import type { ApiAudit } from './db';
import { listVisibleRows } from './list-visible-rows';
import type { AuditedImpRef } from './list-visible-rows';
import type { ImpDatabase } from './open-database';

/* @internal */
export const API_AUDIT_ROWS = 10_000;

export interface NewApiCall {
  readonly at: Date;
  readonly procedure: string;
  readonly actor: ApiActor;
  readonly actorName: string;
  readonly impName: string | null;
  readonly impId: string | null;
  readonly impProject: string | null;
  readonly outcome: string;
  readonly durationMs: number;
  readonly detail: string | null;
}

export async function writeApiCall(db: ImpDatabase, call: NewApiCall): Promise<void> {
  const row = await db
    .insertInto('api_audit')
    .values({
      at: call.at.getTime(),
      procedure: call.procedure,
      actor: call.actor,
      actor_name: call.actorName,
      imp_name: call.impName,
      imp_id: call.impId,
      imp_project: call.impProject,
      outcome: call.outcome,
      duration_ms: call.durationMs,
      detail: call.detail,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  if (row.id > API_AUDIT_ROWS) {
    await db
      .deleteFrom('api_audit')
      .where('id', '<=', row.id - API_AUDIT_ROWS)
      .execute();
  }
}

export async function listApiCalls(
  db: ImpDatabase,
  impName: string | null,
  limit: number,
  isVisible: ((imp: AuditedImpRef) => boolean) | null,
): Promise<ApiCall[]> {
  const isRowVisible =
    isVisible === null
      ? null
      : (row: Readonly<Selectable<ApiAudit>>) =>
          isVisible({ id: row.imp_id, name: row.imp_name, project: row.imp_project });

  const rows = await listVisibleRows(
    (beforeId, size) => {
      const base = db.selectFrom('api_audit').selectAll().orderBy('id', 'desc').limit(size);

      // a name addresses the imp with no project, so a call on a project imp of that name is left
      // out
      const named =
        impName === null
          ? base
          : base.where('imp_name', '=', impName).where('imp_project', 'is', null);

      return (beforeId === null ? named : named.where('id', '<', beforeId)).execute();
    },
    isRowVisible,
    limit,
  );

  return rows.map((row) => toApiCall(row));
}

function toApiCall(row: Readonly<Selectable<ApiAudit>>): ApiCall {
  const call: ApiCall = {
    at: new Date(row.at),
    procedure: row.procedure,
    actor: row.actor,
    outcome: row.outcome,
    durationMs: row.duration_ms,
  };

  if (row.actor_name !== null) {
    call.actorName = row.actor_name;
  }

  if (row.imp_name !== null) {
    call.imp = formatImpRef({ project: row.imp_project, name: row.imp_name });
  }

  if (row.detail !== null) {
    call.detail = row.detail;
  }

  return call;
}
