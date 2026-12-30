import type { PublicPart, PublicProcedure, PublicProcedures } from '@impz/api/public';
import invariant from 'tiny-invariant';
import { checkProcedureTargets } from './check-procedure-targets';
import type { TargetSchemas } from './check-procedure-targets';
import type { LegacyApi } from './read-public-api-source';
import type { PublicSource } from './read-public-parts';

interface PathOwner {
  readonly owner: string;
  readonly path: string;
  readonly declaration: PublicProcedure;
  readonly errors: readonly string[];
}

export interface PublicApi {
  readonly parts: readonly PublicSource[];
  readonly errors: ReadonlyMap<string, string>;
  readonly flags: ReadonlyMap<string, string>;
  readonly procedures: readonly PathOwner[];
  readonly implicit: ReadonlyMap<string, number | null>;
  readonly branches: ReadonlySet<string>;
  readonly groups: readonly string[];
}

export const PUBLISHED_SHARED_ERROR_STATUSES = new Map<string, number | null>([
  ['UNAUTHORIZED', null],
  ['BUSY', 409],
  ['HOST_NEEDS_REBOOT', 503],
  ['VM_ALIVE', 409],
  ['START_FAILED', 500],
  ['HOOK_SILENT', 504],
]);

// The published contract has no generated procedure that may stop an imp yet.
export const SHARED_ERROR_STATUSES = new Map([...PUBLISHED_SHARED_ERROR_STATUSES, ['IN_USE', 409]]);

export function resolvePublicApi(
  parts: readonly PublicSource[],
  legacy: LegacyApi,
  schemas: TargetSchemas,
): PublicApi {
  for (const code of legacy.errors) {
    invariant(!SHARED_ERROR_STATUSES.has(code), `Duplicate error: ${code}`);
  }

  const errors = new Map<string, string>();
  const flags = new Map<string, string>();
  const fields = new Set<string>();

  const procedures: PathOwner[] = [];

  const implicit = new Map(PUBLISHED_SHARED_ERROR_STATUSES);
  const groups = new Set(legacy.groups);
  const paths = new Set<string>();
  const prefixes = new Set<string>();

  const hooks: { start: string[]; stop: string[]; claim: string[] } = {
    start: [
      'RAM_BUDGET_EXCEEDED',
      'DISK_FULL',
      'HOST_NEEDS_REBOOT',
      'VM_ALIVE',
      'START_FAILED',
      'HOOK_SILENT',
    ],
    stop: ['VM_ALIVE', 'DISK_FULL', 'IN_USE', 'HOOK_SILENT'],
    claim: ['MOVING'],
  };

  const register = (path: string): void => {
    const names = path.split('.');
    const branch: string[] = [];

    for (const name of names.slice(0, -1)) {
      branch.push(name);

      const prefix = branch.join('.');

      invariant(!paths.has(prefix), `Procedure collides with group: ${prefix}`);

      prefixes.add(prefix);
    }

    invariant(!paths.has(path) && !prefixes.has(path), `Duplicate procedure: ${path}`);

    paths.add(path);
  };

  for (const path of legacy.paths) {
    register(path);
  }

  const reserved = new Set([...legacy.reserved, 'CLAIM_CHANGED', 'CLAIM_ENDED']);
  const branches = new Set(prefixes);

  for (const part of parts) {
    const name = part.name;
    const api = part.api;

    for (const code of Object.keys(api.errors ?? {})) {
      invariant(
        !legacy.errors.includes(code) &&
          !reserved.has(code) &&
          !errors.has(code) &&
          !SHARED_ERROR_STATUSES.has(code),
        `Duplicate error: ${code}`,
      );

      errors.set(code, name);
    }

    for (const flag of Object.keys(api.flags ?? {}).toSorted()) {
      invariant(!legacy.flags.includes(flag) && !flags.has(flag), `Duplicate flag: ${flag}`);

      flags.set(flag, name);
    }

    for (const field of Object.keys(api.impFields ?? {})) {
      invariant(
        !legacy.fields.includes(field) && !fields.has(field),
        `Duplicate imp field: ${field}`,
      );

      fields.add(field);
    }

    hooks.start.push(...(api.hookCodes?.start ?? []));
    hooks.stop.push(...(api.hookCodes?.stop ?? []));
    hooks.claim.push(...(api.claimCodes ?? []));
  }

  const checkCode = (code: string): void => {
    invariant(
      legacy.errors.includes(code) || errors.has(code) || SHARED_ERROR_STATUSES.has(code),
      `Unknown error: ${code}`,
    );
  };

  const visit = (owner: string, group: PublicProcedures, prefix: string): void => {
    for (const [key, node] of Object.entries(group)) {
      const path = prefix ? `${prefix}.${key}` : key;

      if (!isProcedure(node)) {
        invariant(Object.keys(node).length > 0, `Empty procedure branch: ${path}`);
        visit(owner, node, path);
        continue;
      }

      invariant(prefix.length > 0, `Procedure needs a group: ${path}`);
      register(path);
      checkProcedureTargets(path, node, schemas);

      groups.add(path.split('.')[0] ?? '');

      const access = node.rules.access;
      const refusals = node.rules.refusals;
      const may = node.rules.may;

      const codes = new Set(refusals);

      if (access.on !== 'none') {
        codes.add('UNAUTHORIZED');
        codes.add('FORBIDDEN');
      }

      if (access.on === 'imp' || access.on === 'grant') {
        for (const code of ['NOT_FOUND', 'BUSY', 'PARKED', 'SERVICE_UNAVAILABLE', ...hooks.claim]) {
          codes.add(code);
        }
      }

      for (const hook of may ?? []) {
        for (const code of hooks[hook]) {
          codes.add(code);
        }
      }

      for (const code of codes) {
        checkCode(code);

        const status = SHARED_ERROR_STATUSES.get(code);

        if (status !== undefined) {
          implicit.set(code, status);
        }
      }

      procedures.push({ owner, path, declaration: node, errors: [...codes].toSorted() });
    }
  };

  for (const part of parts) {
    const name = part.name;
    const api = part.api;

    checkReferences(api, checkCode);

    if (api.procedures !== undefined) {
      visit(name, api.procedures, '');
    }
  }

  return {
    parts,
    errors,
    flags,
    procedures,
    implicit,
    branches,
    groups: [...groups].toSorted(),
  };
}

function isProcedure(value: PublicProcedures | PublicProcedure): value is PublicProcedure {
  return 'rules' in value && 'input' in value && 'output' in value && 'access' in value.rules;
}

function checkReferences(api: PublicPart, check: (code: string) => void): void {
  for (const code of [
    ...(api.hookCodes?.start ?? []),
    ...(api.hookCodes?.stop ?? []),
    ...(api.claimCodes ?? []),
  ]) {
    check(code);
  }
}
