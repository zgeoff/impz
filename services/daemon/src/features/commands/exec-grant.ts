import type { Scope } from '@impz/api';
import { formatPrincipal } from '../../platform/caller/format-principal';
import type { AccessRequest, Decision, Principal } from '../../platform/caller/types';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import {
  buildForbiddenError,
  buildNotFoundError,
} from '../../platform/errors/build-not-found-error';
import type { ExecBackend } from '../../vm/guest-channels/types';

// Each start checks the scope so a client can read the refusal on the socket.
export interface ExecGrant {
  readonly principal: Principal;

  // the imp an exec ticket was issued for, by its ID; null for a caller that holds no ticket
  readonly impId: string | null;
}

export interface CommandAccess {
  readonly checkAccess: (request: Readonly<AccessRequest>) => Decision;
  readonly isHostManager: (principal: Readonly<Principal>, nowMs: number) => boolean;
  readonly toCallerError: (
    error: unknown,
    viewer: { readonly principal: Readonly<Principal>; readonly nowMs: number } | null,
  ) => unknown;
}

export function buildGrantedBackend(
  backend: ExecBackend,
  grant: Readonly<ExecGrant> | undefined,
  view: Readonly<{
    now: () => number;
    imps: { readonly readImpRecord: (ref: string) => Promise<ImpRecord | undefined> };
    access: CommandAccess;
  }>,
): ExecBackend {
  const principal = grant?.principal ?? null;

  const checkImpAccess = (caller: Principal, record: ImpRecord, scope: Scope, now: number) =>
    view.access.checkAccess({
      principal: caller,
      scope,
      now,
      target: { on: 'imps', imps: [toImpAttributes(record)], becomes: null },
    });

  // The imp the open acts on: the one the caller already read and recorded, read again by its ID,
  // so the grant is checked on the imp the open reaches, never on whatever the name holds by then.
  const readOpenedImp = async (
    name: string,
    target: Readonly<ImpTarget> | undefined,
  ): Promise<ImpRecord | undefined> => {
    if (target?.kind === 'none') {
      return undefined;
    }

    const reference = target?.kind === 'resolved' ? target.imp.id : name;

    const record = await view.imps.readImpRecord(reference);

    return record?.claim?.isHidden === true ? undefined : record;
  };

  const checkGrant = async (
    name: string,
    target: Readonly<ImpTarget> | undefined,
  ): Promise<Error | null> => {
    if (grant === undefined || principal === null) {
      return buildForbiddenError('the exec socket was not authorized');
    }

    const record = await readOpenedImp(name, target);

    const now = view.now();

    if (record === undefined || record.moveState === 'receiving' || record.moveState === 'moved') {
      return buildNotFoundError('imp', name);
    }

    // Access checks expiry before scope. The refusal still has to hide an out-of-scope imp.
    const sight = checkImpAccess({ ...principal, expiresAt: null }, record, 'read', now);

    if (!sight.allowed && sight.reason === 'imp_out_of_scope') {
      return buildNotFoundError('imp', name);
    }

    if (grant.impId !== null && record.id !== grant.impId) {
      return buildForbiddenError('the exec ticket is for another imp');
    }

    return checkImpAccess(principal, record, 'exec', now).allowed
      ? null
      : buildForbiddenError(`${formatPrincipal(grant.principal)} may not exec in imp ${name}`);
  };

  const checkCopyAsRoot = async (
    name: string,
    target: Readonly<ImpTarget> | undefined,
  ): Promise<Error | null> => {
    if (grant === undefined || principal === null) {
      return buildForbiddenError('the exec socket was not authorized');
    }

    const record = await readOpenedImp(name, target);

    if (record === undefined) {
      return buildNotFoundError('imp', name);
    }

    return checkImpAccess(principal, record, 'manage', view.now()).allowed
      ? null
      : buildForbiddenError(
          `${formatPrincipal(grant.principal)} needs scope manage to copy as root`,
        );
  };

  const checkOuter = (): Error | null => {
    if (grant === undefined || grant.impId !== null) {
      return buildForbiddenError('an exec ticket cannot run an exec in the agent');
    }

    if (principal === null || !view.access.isHostManager(principal, view.now())) {
      return buildForbiddenError(
        `${formatPrincipal(grant.principal)} needs host-wide scope manage to exec in the agent`,
      );
    }

    return null;
  };

  const openAsCaller = async <T>(opening: Promise<T>): Promise<T> => {
    try {
      return await opening;
    } catch (error) {
      const viewer =
        grant === undefined || principal === null ? null : { principal, nowMs: view.now() };

      throw view.access.toCallerError(error, viewer);
    }
  };

  return {
    // A tool runs as root, which `exec` scope must not reach, so it needs
    // `manage`, and a ticket never starts one.
    openExec: async (name, request, feature, target) => {
      const ungranted = await checkGrant(name, target);

      const refused = ungranted ?? (request.outer === true ? checkOuter() : null);

      if (refused !== null) {
        throw refused;
      }

      if (feature === undefined || request.outer === true) {
        return openAsCaller(backend.openExec(name, request, feature, target));
      }

      if (grant?.impId !== null) {
        throw buildForbiddenError('an exec ticket cannot run a tool');
      }

      const unmanaged = await checkCopyAsRoot(name, target);

      if (unmanaged !== null) {
        throw unmanaged;
      }

      return openAsCaller(backend.openExec(name, request, feature, target));
    },
    openAttach: async (name, request, target) => {
      const refused = await checkGrant(name, target);

      if (refused !== null) {
        throw refused;
      }

      return openAsCaller(backend.openAttach(name, request, target));
    },
  };
}
