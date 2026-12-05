import { toCallerError } from '../../identity/auth/require-lease-holder';
import type { ExecBackend } from '../../imps/exec/exec-session';
import type { ImpService } from '../../imps/imps/imp-service';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import { buildForbiddenError } from '../../platform/errors/build-not-found-error';
import { buildUnknownImp } from '../../platform/principal/build-unknown-imp';
import { formatCaller } from '../../platform/principal/caller';
import type { Caller } from '../../platform/principal/caller';
import { decide } from '../../platform/principal/decide';
import { isHostManager } from '../../platform/principal/is-host-manager';
import { toPrincipal } from '../../platform/principal/to-principal';
import { readImpAllowed } from '../read-imp-allowed';

// Each start checks the scope, so a client reads FORBIDDEN on the socket
// instead of a refused upgrade it cannot read.
export interface ExecGrant {
  readonly caller: Caller;
  readonly name: string | null;
}

export function buildGrantedBackend(
  backend: ExecBackend,
  grant: Readonly<ExecGrant> | undefined,
  view: Readonly<{
    hostId: string;
    now: () => number;
    imps: Pick<ImpService, 'readImpRecord'>;
  }>,
): ExecBackend {
  const principal = grant === undefined ? null : toPrincipal(grant.caller, view.hostId);

  const checkGrant = async (name: string): Promise<Error | null> => {
    if (grant === undefined || principal === null) {
      return buildForbiddenError('the exec socket was not authorized');
    }

    if (grant.name !== null && name !== grant.name) {
      return buildForbiddenError(`the exec ticket is for imp ${grant.name}`);
    }

    const isAllowed = await readImpAllowed(view.imps, {
      principal,
      name,
      scope: 'exec',
      nowMs: view.now(),
    });

    return isAllowed
      ? null
      : buildForbiddenError(`${formatCaller(grant.caller)} may not exec in imp ${name}`);
  };

  const checkCopyAsRoot = async (name: string): Promise<Error | null> => {
    if (grant === undefined || principal === null) {
      return buildForbiddenError('the exec socket was not authorized');
    }

    const record = await view.imps.readImpRecord(name);

    const imp = record === undefined ? buildUnknownImp(name) : toImpAttributes(record);

    const decision = decide({
      principal,
      scope: 'manage',
      target: { on: 'imps', imps: [imp], becomes: null },
      now: view.now(),
    });

    return decision.allowed
      ? null
      : buildForbiddenError(`${formatCaller(grant.caller)} needs scope manage to copy as root`);
  };

  const checkOuter = (): Error | null => {
    if (grant === undefined || grant.name !== null) {
      return buildForbiddenError('an exec ticket cannot run an exec in the agent');
    }

    if (principal === null || !isHostManager(principal, view.now())) {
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
    openExec: async (name, request, feature) => {
      const ungranted = await checkGrant(name);

      const refused = ungranted ?? (request.outer === true ? checkOuter() : null);

      if (refused !== null) {
        throw refused;
      }

      if (feature === undefined || request.outer === true) {
        return openAsCaller(backend.openExec(name, request, feature));
      }

      if (grant?.name !== null) {
        throw buildForbiddenError('an exec ticket cannot run a tool');
      }

      const unmanaged = await checkCopyAsRoot(name);

      if (unmanaged !== null) {
        throw unmanaged;
      }

      return openAsCaller(backend.openExec(name, request, feature));
    },
    openAttach: async (name, request) => {
      const refused = await checkGrant(name);

      if (refused !== null) {
        throw refused;
      }

      return openAsCaller(backend.openAttach(name, request));
    },
    recordActivity: (name) => backend.recordActivity(name),
  };
}
