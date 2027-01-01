import type { Caller } from '../api/types';
import { IMP_RUN_DIR } from '../core/drivers/vm/imp-run-dir';
import { toRefused } from '../core/fits/to-refused';
import { buildRefused, isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import { createGuestListeners } from '../core/uses/create-guest-listeners';
import { openCountedStream } from '../core/uses/open-counted-stream';
import { MAX_RELAYS_PER_FORWARD, runGuestListener } from '../core/uses/run-guest-listener';
import type { OpenGuest } from '../core/uses/types';
import type { Ask } from '../core/write-imp/ask';
import type { Imp } from '../core/write-imp/imp';
import type { ImpDatabase } from '../platform/db/open-database';
import { readImpByRef } from '../platform/db/read-imp-by-ref';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { findSignalNumber, getSignalName } from '../platform/process/get-signal-name';
import type { AuthorizedKeys } from '../platform/ssh/authorized-keys';
import { loadOrCreateHostKey } from '../platform/ssh/load-or-create-host-key';
import type { Revocations } from '../services/access/auth/revocations';
import type { TokenStore } from '../services/access/auth/token-store';
import { createLoginAccess } from '../services/access/create-login-access';
import type { DialStream } from '../vm/agent-client/dial-stream';
import { formatGuestFailure } from '../vm/agent-client/format-guest-failure';
import { buildGuestCalls } from './build-guest-calls';
import type { SshDeps } from './create-parts';
import type { ProgramAccess } from './create-program-access';
import { makeGuestOpener } from './make-guest-opener';
import { toAgentRefusal } from './to-agent-refusal';
import type { GuestRuntime } from './types';

interface SshCore {
  readonly db: ImpDatabase;
  readonly readViewImps: (ids: readonly string[]) => Promise<readonly Imp[]>;
}

interface SshKeys {
  readonly tokens: Pick<TokenStore, 'findSshKey'>;

  // null while the file is off
  readonly authorizedKeys: AuthorizedKeys | null;
  readonly revocations: Pick<Revocations, 'readSignal'>;
  readonly hostId: string;
}

interface SshHost extends Pick<SshDeps, 'background'> {
  readonly clock: { readonly now: () => number; readonly schedule: SshDeps['schedule'] };
}

interface SshCalls {
  readonly clients: Pick<ProgramAccess, 'access' | 'checkStoredImp' | 'openProgram'>;
  readonly runtime: GuestRuntime;
  readonly keys: SshKeys;
}

export function createSshDeps(core: SshCore, host: SshHost, calls: SshCalls): SshDeps {
  const clients = calls.clients;
  const keys = calls.keys;
  const now = host.clock.now;
  const logger = getImpdLogger('ssh');

  const loginAccess = createLoginAccess({
    findBound: keys.tokens.findSshKey,
    file: keys.authorizedKeys,
    hostId: keys.hostId,
    revocations: keys.revocations,
    now,
  });

  const openGuest = makeGuestOpener({
    openGuest: calls.runtime.openGuest,
    now,
    toRefusal: (error) => toRefused(toAgentRefusal(error)),
  });

  const guestCalls = buildGuestCalls(calls.runtime.findPaths);
  const listeners = createGuestListeners();

  const openStream = async (
    caller: Caller,
    ask: Ask,
    mode: 'wake' | 'wait',
    open: (guest: OpenGuest) => Promise<DialStream | Refused>,
  ) => {
    const guest = await openGuest(caller, ask, { countAs: 'ssh', mode });

    return isRefused(guest) ? guest : openCountedStream(guest, () => open(guest), ask.signal);
  };

  return {
    loadHostKey: loadOrCreateHostKey,
    background: host.background,
    schedule: host.clock.schedule,
    nowMs: now,
    log: {
      info: (message, fields) => {
        logger.info(message, fields ?? {});
      },
      warn: (message, fields) => {
        logger.warning(message, fields ?? {});
      },
    },
    readImp: async (ref) => {
      const found = await readImpByRef(core.db, ref);

      if (found === undefined) {
        return null;
      }

      const [imp] = await core.readViewImps([found.id]);

      return imp ?? null;
    },
    checkStoredImp: clients.checkStoredImp,
    access: {
      ...loginAccess,
      checkImp: clients.access.checkImp,
      recordCall: clients.access.recordCall,
    },
    openGuest: (caller, ask, use) => openGuest(caller, ask, { countAs: use.countAs, mode: 'wake' }),
    openProgram: clients.openProgram,
    openDial: (caller, ask, target) =>
      openStream(caller, ask, 'wake', (guest) => guestCalls.dial(guest, target)),
    openListener: async (caller, ask, spec) => {
      const guest = await openGuest(caller, ask, { countAs: null, mode: 'wake' });

      if (isRefused(guest)) {
        return guest;
      }

      const listener = await openCountedStream(
        guest,
        () => guestCalls.listen(guest, spec),
        ask.signal,
      );

      return isRefused(listener) ? listener : listeners.register(guest, listener);
    },

    // "wait" never wakes, because a sleep ends the listener with every client that waits on it
    openAccept: (caller, ask, client) =>
      openStream(caller, ask, 'wait', (guest) => {
        const listenerID = listeners.findListenerID(guest, client.listenerID);

        return listenerID === null
          ? Promise.resolve(
              buildRefused('NOT_FOUND', 'the listener is gone from this guest; listen again'),
            )
          : guestCalls.accept(guest, listenerID, client.id);
      }),
    channels: {
      runGuestListener,
      maxRelays: MAX_RELAYS_PER_FORWARD,
      runDir: IMP_RUN_DIR,
      formatFailure: formatGuestFailure,
      findSignalNumber,
      getSignalName,
    },
  };
}
