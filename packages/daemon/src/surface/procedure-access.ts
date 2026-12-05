import { callerContract, collectProcedureAccess } from '@impz/api';
import type { CallerAccess, ProcedureMeta } from '@impz/api';

export type Access = CallerAccess;

/* @internal */
export const PROCEDURE_ACCESS: Readonly<Record<string, Access>> = Object.fromEntries(
  collectProcedureAccess(callerContract).flatMap((entry) => {
    const access = toCallerAccess(entry.access);

    return access === null ? [] : [[entry.path, access]];
  }),
);

const ACCESS_BY_PATH: ReadonlyMap<string, Access> = new Map(Object.entries(PROCEDURE_ACCESS));

/* @internal */
export function findAccess(procedure: string): Access | null {
  return ACCESS_BY_PATH.get(procedure) ?? null;
}

export function findDeclaredAccess(meta: Readonly<ProcedureMeta>): Access | null {
  return toCallerAccess(meta.access ?? null);
}

/* @internal */
export function isAuditedProcedure(procedure: string): boolean {
  return isAuditedAccess(findAccess(procedure));
}

export function isAuditedAccess(access: Readonly<Access> | null): boolean {
  return access === null || (access.scope !== 'read' && access.audit === undefined);
}

/* @internal */
export function isRefusalAudited(procedure: string): boolean {
  return isRefusalAuditedAccess(findAccess(procedure));
}

export function isRefusalAuditedAccess(access: Readonly<Access> | null): boolean {
  return access?.audit === 'refusals';
}

function toCallerAccess(access: Readonly<ProcedureMeta>['access'] | null): Access | null {
  return access === undefined || access === null || access.on === 'none' ? null : access;
}

export function findField(input: unknown, field: string): string | null {
  if (typeof input !== 'object' || input === null) {
    return null;
  }

  const value: unknown = Reflect.get(input, field);

  return typeof value === 'string' ? value : null;
}
