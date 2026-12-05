import { callerContract, collectProcedureAccess } from '@impz/api';
import type { CallerAccess, ProcedureMeta } from '@impz/api';
import type { GrantAuthority } from '../../platform/db/create-checked-grant';
import type { ForkAuthority } from '../../platform/db/create-fork-grants';
import { formatCaller } from '../../platform/principal/caller';
import type { Caller } from '../../platform/principal/caller';

export type Access = CallerAccess;

/* @internal */
export const ACCESS_POLICY: Readonly<Record<string, Access>> = Object.fromEntries(
  collectProcedureAccess(callerContract).flatMap((entry) => {
    const access = toCallerAccess(entry.access);

    return access === null ? [] : [[entry.path, access]];
  }),
);

const ACCESS_BY_PATH: ReadonlyMap<string, Access> = new Map(Object.entries(ACCESS_POLICY));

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

export function findGrantAuthority(
  caller: Readonly<Caller>,
  secret: string,
): GrantAuthority | null {
  if (caller.imps === null) {
    return null;
  }

  const entry = caller.grantable.find((each) => each.name === secret);

  if (entry === undefined || caller.tokenId === null) {
    throw new Error(`${formatCaller(caller)} reached a grant of ${secret} it may not make`);
  }

  return { tokenId: caller.tokenId, generation: entry.generation };
}

export function findForkAuthority(caller: Readonly<Caller>): ForkAuthority | null {
  return caller.imps === null ? null : { tokenId: caller.tokenId, grantable: caller.grantable };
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
