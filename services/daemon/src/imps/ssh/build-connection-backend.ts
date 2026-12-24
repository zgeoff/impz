import { formatImpRef } from '@impz/api';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import { buildForbiddenError } from '../../platform/errors/build-not-found-error';
import { formatPrincipal } from '../../platform/principal/format-principal';
import { isImpVisible } from '../../platform/principal/is-imp-visible';
import type { Principal } from '../../platform/principal/types';
import { stopGuestClient } from '../../vm/guest-channels/stop-guest-client';
import { buildSshTarget } from './build-ssh-target';
import type { SshBackend, SshConnectionBackend, SshImp } from './ssh-connection-context';

interface ConnectionBackendDeps {
  readonly backend: SshBackend;
  readonly imp: SshImp;
  readonly principal: Readonly<Principal>;
  readonly now: () => number;
}

export function buildConnectionBackend(deps: ConnectionBackendDeps): SshConnectionBackend {
  const backend = deps.backend;
  const imp = deps.imp;
  const principal = deps.principal;

  const requireAccess = async (): Promise<void> => {
    const current = await backend.readImp(imp.id);

    if (
      current === undefined ||
      !isImpVisible(principal, toImpAttributes(current), 'exec', deps.now())
    ) {
      // the name the login used, because the caller may not see the project the imp moved to
      throw buildForbiddenError(
        `${formatPrincipal(principal)} may not exec in imp ${formatImpRef(imp)}`,
      );
    }
  };

  return {
    ...backend,
    requireAccess,
    requireRunning: async (...args) => {
      await requireAccess();

      return backend.requireRunning(...args);
    },
    openExec: (reference, request, feature, who) =>
      backend.openExec(reference, request, feature, { ...who, requireAccess }),
    openDial: async (...args) => {
      await requireAccess();

      return backend.openDial(...args);
    },
    openListener: async (...args) => {
      await requireAccess();

      return backend.openListener(...args);
    },
    openAccept: async (...args) => {
      await requireAccess();

      return backend.openAccept(...args);
    },

    // The guest's client waits until impd takes its connection, so a caller without access still
    // closes it. The target names no caller, because an expired credential would fail the close.
    refuseGuestClient: (listenerID, id) =>
      stopGuestClient(() =>
        backend.openAccept(buildSshTarget(imp, undefined), listenerID, id, 'ssh'),
      ),
  };
}
