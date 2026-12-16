import { parseImpRef } from '@impz/api';
import { toCallerError } from '../../identity/auth/require-lease-holder';
import type { ExecBackend } from '../../imps/exec/exec-session';
import type { ImpService } from '../../imps/imps/imp-service';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { buildForbiddenError } from '../../platform/errors/build-not-found-error';
import { decide } from '../../platform/principal/decide';
import { formatPrincipal } from '../../platform/principal/format-principal';
import { isHostManager } from '../../platform/principal/is-host-manager';
import { isImpVisible } from '../../platform/principal/is-imp-visible';
import type { Principal } from '../../platform/principal/types';
import { buildNamedAttributes } from '../require-call-access';

// Each start checks the scope, so a client reads FORBIDDEN on the socket
// instead of a refused upgrade it cannot read.
export interface ExecGrant {
  readonly principal: Principal;

  // the imp an exec ticket was issued for, by its ID; null for a caller that holds no ticket
  readonly impId: string | null;
}

export function buildGrantedBackend(
  backend: ExecBackend,
  grant: Readonly<ExecGrant> | undefined,
  view: Readonly<{
    now: () => number;
    imps: Pick<ImpService, 'readImpRecord'>;
  }>,
): ExecBackend {
  const principal = grant?.principal ?? null;

  // The imp the open acts on: the one the caller already read and recorded, read again by its ID,
  // so the grant is checked on the imp the open reaches, never on whatever the name holds by then.
  const readOpenedImp = (
    name: string,
    target: Readonly<ImpTarget> | undefined,
  ): Promise<ImpRecord | undefined> => {
    if (target?.kind === 'resolved') {
      return view.imps.readImpRecord(target.imp.id);
    }

    if (target?.kind === 'none') {
      return Promise.resolve(undefined);
    }

    return view.imps.readImpRecord(name);
  };

  const checkGrant = async (
    name: string,
    target: Readonly<ImpTarget> | undefined,
  ): Promise<Error | null> => {
    if (grant === undefined || principal === null) {
      return buildForbiddenError('the exec socket was not authorized');
    }

    const record = await readOpenedImp(name, target);

    if (grant.impId !== null && record?.id !== grant.impId) {
      return buildForbiddenError('the exec ticket is for another imp');
    }

    const isAllowed = isImpVisible(
      principal,
      buildNamedAttributes(name, parseImpRef(name), record),
      'exec',
      view.now(),
    );

    return isAllowed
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

    const imp = buildNamedAttributes(name, parseImpRef(name), record);

    const decision = decide({
      principal,
      scope: 'manage',
      target: { on: 'imps', imps: [imp], becomes: null },
      now: view.now(),
    });

    return decision.allowed
      ? null
      : buildForbiddenError(
          `${formatPrincipal(grant.principal)} needs scope manage to copy as root`,
        );
  };

  const checkOuter = (): Error | null => {
    if (grant === undefined || grant.impId !== null) {
      return buildForbiddenError('an exec ticket cannot run an exec in the agent');
    }

    if (principal === null || !isHostManager(principal, view.now())) {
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

      throw toCallerError(error, viewer);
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
    recordActivity: (name) => backend.recordActivity(name),
  };
}
