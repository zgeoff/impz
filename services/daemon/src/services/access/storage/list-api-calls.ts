import { formatImpRef } from '@impz/api';
import type { ApiActor, ApiCall, ImpRef } from '@impz/api';
import { toTagged } from '@zgeoff/std';
import { match } from 'ts-pattern';
import type { ImpID } from '../../../core/tables/types';
import { listVisibleRows } from '../../../platform/db/list-visible-rows';
import type { AuditedImpRef } from '../../../platform/db/list-visible-rows';
import type { Rows } from '../generated-tables';
import { resolveAccessTables } from './resolve-access-tables';
import type { AccessTableSource } from './types';
import { withAccessWrite } from './with-access-write';

/* @internal */
export const API_AUDIT_ROWS = 10_000;

export interface NewApiCall {
  readonly at: Date;
  readonly procedure: string;
  readonly actor: ApiActor;
  readonly actorName: string | null;
  readonly impName: string | null;
  readonly impId: string | null;
  readonly impProject: string | null;
  readonly outcome: string;
  readonly durationMs: number;
  readonly detail: string | null;
}

type AuditRow = Rows['own']['api_audit'];

export function writeApiCall(source: AccessTableSource, call: NewApiCall): Promise<void> {
  return withAccessWrite(source, (storage, trx) =>
    storage.tables.append(
      trx,
      'api_audit',
      {
        at: call.at.getTime(),
        procedure: call.procedure,
        actor: call.actor,
        actor_name: call.actorName,
        imp_name: call.impName,
        impID: call.impId === null ? null : toTagged<ImpID>(call.impId),
        imp_project: call.impProject,
        outcome: call.outcome,
        duration_ms: call.durationMs,
        detail: call.detail,
      },
      API_AUDIT_ROWS,
    ),
  );
}

export async function listApiCalls(
  source: AccessTableSource,
  imp: Readonly<ImpRef> | null,
  limit: number,
  isVisible: ((imp: AuditedImpRef) => boolean) | null,
): Promise<ApiCall[]> {
  const storage = await resolveAccessTables(source);

  // a row records neither the owner nor the labels of its imp
  const isRowVisible =
    isVisible === null
      ? null
      : (row: AuditRow) =>
          isVisible({
            id: row.impID,
            name: row.imp_name,
            project: row.imp_project,
            owner: null,
            labels: {},
          });

  const rows = await listVisibleRows(
    async (beforeId, size) => {
      const base = storage.tables.select().from('api_audit').orderBy('id', 'desc').limit(size);

      // an ID matches the rows of that imp; a plain name, the rows of the imp with no project
      const named = match(imp)
        .with(null, () => base)
        .with({ kind: 'id' }, (byID) => base.where('impID', '=', toTagged<ImpID>(byID.id)))
        .with({ kind: 'name', project: null }, (byName) =>
          base.where('imp_name', '=', byName.name).where('imp_project', '=', null),
        )
        .with({ kind: 'name' }, (byName) =>
          base.where('imp_name', '=', byName.name).where('imp_project', '=', byName.project),
        )
        .exhaustive();

      const page = await (beforeId === null ? named : named.where('id', '<', beforeId)).list();

      return [...page];
    },
    isRowVisible,
    limit,
  );

  return rows.map((row) => toApiCall(row));
}

function toApiCall(row: AuditRow): ApiCall {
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
