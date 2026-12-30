import type { CallerAccess, ProcedureMeta } from '@impz/api';

export function findDeclaredAccess(meta: Readonly<ProcedureMeta>): CallerAccess | null {
  const access = meta.access;

  return access === undefined || access.on === 'none' ? null : access;
}

export function isAuditedAccess(access: Readonly<CallerAccess> | null): boolean {
  return access === null || (access.scope !== 'read' && access.audit === undefined);
}

export function isRefusalAuditedAccess(access: Readonly<CallerAccess> | null): boolean {
  return access?.audit === 'refusals';
}
