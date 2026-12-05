import { hasScope } from '@impz/api';
import { toCallerError } from '../../identity/auth/require-lease-holder';
import type { ExecBackend } from '../../imps/exec/exec-session';
import { buildForbiddenError } from '../../platform/errors/build-not-found-error';
import { formatCaller, isCallerAllowed } from '../../platform/principal/caller';
import type { Caller } from '../../platform/principal/caller';
import { toPrincipal } from '../../platform/principal/to-principal';
import { findImpRefusal } from '../find-imp-refusal';

// Each start checks the scope, so a client reads FORBIDDEN on the socket
// instead of a refused upgrade it cannot read.
export interface ExecGrant {
  readonly caller: Caller;
  readonly name: string | null;
}

export function buildGrantedBackend(
  backend: ExecBackend,
  grant: Readonly<ExecGrant> | undefined,
  view: Readonly<{ hostId: string; now: () => number }>,
): ExecBackend {
  const checkGrant = (name: string): Error | null => {
    if (grant === undefined) {
      return buildForbiddenError('the exec socket was not authorized');
    }

    if (grant.name !== null && name !== grant.name) {
      return buildForbiddenError(`the exec ticket is for imp ${grant.name}`);
    }

    return findImpRefusal(grant.caller, 'exec', name, 'exec in');
  };

  const checkOuter = (): Error | null => {
    if (grant === undefined || grant.name !== null) {
      return buildForbiddenError('an exec ticket cannot run an exec in the agent');
    }

    if (grant.caller.imps !== null || !hasScope(grant.caller.scope, 'manage')) {
      return buildForbiddenError(
        `${formatCaller(grant.caller)} needs host-wide scope manage to exec in the agent`,
      );
    }

    return null;
  };

  const openAsCaller = async <T>(opening: Promise<T>): Promise<T> => {
    try {
      return await opening;
    } catch (error) {
      const viewer =
        grant === undefined
          ? null
          : {
              caller: grant.caller,
              principal: toPrincipal(grant.caller, view.hostId),
              nowMs: view.now(),
            };

      throw toCallerError(error, viewer);
    }
  };

  return {
    // A tool runs as root, which `exec` scope must not reach, so it needs
    // `manage`, and a ticket never starts one.
    openExec: (name, request, feature) => {
      const refused = checkGrant(name) ?? (request.outer === true ? checkOuter() : null);

      if (refused !== null) {
        return Promise.reject(refused);
      }

      if (feature === undefined || request.outer === true) {
        return openAsCaller(backend.openExec(name, request, feature));
      }

      if (grant?.name !== null) {
        return Promise.reject(buildForbiddenError('an exec ticket cannot run a tool'));
      }

      if (!isCallerAllowed(grant.caller, 'manage', name)) {
        return Promise.reject(
          buildForbiddenError(`${formatCaller(grant.caller)} needs scope manage to copy as root`),
        );
      }

      return openAsCaller(backend.openExec(name, request, feature));
    },
    openAttach: (name, request) => {
      const refused = checkGrant(name);

      return refused === null
        ? openAsCaller(backend.openAttach(name, request))
        : Promise.reject(refused);
    },
    recordActivity: (name) => backend.recordActivity(name),
  };
}
