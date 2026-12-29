import { formatImpRef } from '@impz/api';
import type { ApiActor, ApiCall, ImpRef } from '@impz/api';
import type { Selectable } from 'kysely';
import { match } from 'ts-pattern';
import type { ApiAudit } from '../../../platform/db/db';
import { listVisibleRows } from '../../../platform/db/list-visible-rows';
import type { AuditedImpRef } from '../../../platform/db/list-visible-rows';
import type { ImpDatabase } from '../../../platform/db/open-database';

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
  imp: Readonly<ImpRef> | null,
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

      // an ID matches the rows of that imp; a plain name, the rows of the imp with no project
      const named = match(imp)
        .with(null, () => base)
        .with({ kind: 'id' }, (byID) => base.where('imp_id', '=', byID.id))
        .with({ kind: 'name', project: null }, (byName) =>
          base.where('imp_name', '=', byName.name).where('imp_project', 'is', null),
        )
        .with({ kind: 'name' }, (byName) =>
          base.where('imp_name', '=', byName.name).where('imp_project', '=', byName.project),
        )
        .exhaustive();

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
