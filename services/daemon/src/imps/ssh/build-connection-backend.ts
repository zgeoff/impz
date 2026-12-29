import { formatImpRef } from '@impz/api';
import { formatPrincipal } from '../../platform/caller/format-principal';
import type { Principal } from '../../platform/caller/types';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import { buildForbiddenError } from '../../platform/errors/build-not-found-error';
import { isImpVisible } from '../../services/access/principal/is-imp-visible';
import { stopGuestClient } from '../../vm/guest-channels/stop-guest-client';
import { buildSshTarget } from './build-ssh-target';
import type { SshBackend, SshConnectionBackend, SshImp } from './ssh-connection-context';

interface ConnectionBackendDeps {
  readonly backend: SshBackend;
  readonly imp: SshImp;
  readonly principal: Readonly<Principal>;
  readonly now: () => number;
  readonly signal: AbortSignal;
}

export function buildConnectionBackend(deps: ConnectionBackendDeps): SshConnectionBackend {
  const backend = deps.backend;
  const imp = deps.imp;
  const principal = deps.principal;

  const requireAccess = async (): Promise<void> => {
    deps.signal.throwIfAborted();

    const current = await backend.readImp(imp.id);

    deps.signal.throwIfAborted();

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
    openGuest: async (target, options) => {
      await requireAccess();

      return backend.openGuest(target, {
        countAs: null,
        mode: 'wake',
        ...options,
        signal: deps.signal,
      });
    },
    openExec: (reference, request, feature, who) => {
      const signal =
        who.signal === undefined ? deps.signal : AbortSignal.any([deps.signal, who.signal]);

      return backend.openExec(reference, request, feature, { ...who, signal, requireAccess });
    },
    openDial: async (name, address, kind, target) => {
      await requireAccess();

      return backend.openDial(name, address, kind, {
        ...(target ?? buildSshTarget(imp, principal)),
        signal: deps.signal,
      });
    },
    openListener: async (name, spec, kind, target) => {
      await requireAccess();

      return backend.openListener(name, spec, kind, {
        ...(target ?? buildSshTarget(imp, principal)),
        signal: deps.signal,
      });
    },
    openAccept: async (target, listener, id, kind) => {
      await requireAccess();

      return backend.openAccept({ ...target, signal: deps.signal }, listener, id, kind);
    },

    // The guest's client waits until impd takes its connection, so a caller without access still
    // closes it. The target names no caller, because an expired credential would fail the close.
    refuseGuestClient: (listenerID, id) =>
      stopGuestClient(() =>
        backend.openAccept(
          { ...buildSshTarget(imp, undefined), signal: deps.signal },
          listenerID,
          id,
          'ssh',
        ),
      ),
  };
}
