import type { Ask, CheckedTarget } from '../core/write-imp/ask';
import type { Imp } from '../core/write-imp/imp';
import type { ImpDatabase } from '../platform/db/open-database';
import { readImpByRef } from '../platform/db/read-imp-by-ref';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { formatKeyFingerprint } from '../platform/ssh/authorized-keys';
import type { AuthorizedKeys } from '../platform/ssh/authorized-keys';
import { createSshDir } from '../platform/ssh/create-ssh-dir';
import { generateEd25519Key } from '../platform/ssh/generate-ed25519-key';
import type { Revocations } from '../services/access/auth/revocations';
import type { TokenStore } from '../services/access/auth/token-store';
import { createLoginAccess } from '../services/access/create-login-access';
import type { DialStream, DialTarget } from '../vm/agent-client/dial-stream';
import type { GuestListener, ListenSpec } from '../vm/agent-client/open-listener';
import { formatGuestFailure } from '../vm/guest-channels/format-guest-failure';
import { findSignalNumber, getSignalName } from '../vm/guest-channels/get-signal-name';
import { IMP_RUN_DIR } from '../vm/guest-channels/imp-run-dir';
import { MAX_RELAYS_PER_FORWARD, runGuestListener } from '../vm/guest-channels/run-guest-listener';
import type { SshDeps } from './create-parts';
import type { ProgramAccess } from './create-program-access';

interface SshUse {
  readonly countAs: 'ssh' | null;
  readonly mode: 'wake';
  readonly signal?: AbortSignal;
}

// the calls of the imp runtime that SSH makes, each on the imp of a checked target
export interface SshRuntime {
  readonly openGuest: (
    target: Readonly<CheckedTarget>,
    options: Readonly<SshUse>,
  ) => Promise<{
    readonly imp: { readonly vmId: string | null };
    readonly wokeMs: number | null;
  }>;
  readonly openDial: (
    name: string,
    target: DialTarget,
    kind: 'ssh',
    imp: Readonly<CheckedTarget>,
  ) => Promise<DialStream>;
  readonly openListener: (
    name: string,
    spec: ListenSpec,
    kind: null,
    imp: Readonly<CheckedTarget>,
  ) => Promise<GuestListener>;
  readonly openAccept: (
    imp: Readonly<CheckedTarget>,
    listener: string,
    connection: number,
    kind: 'ssh',
  ) => Promise<DialStream>;
}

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
  readonly clients: Pick<ProgramAccess, 'access' | 'checkStoredImp' | 'settleOpen' | 'openProgram'>;
  readonly runtime: SshRuntime;
  readonly keys: SshKeys;
}

export function createSshDeps(core: SshCore, host: SshHost, calls: SshCalls): SshDeps {
  const clients = calls.clients;
  const runtime = calls.runtime;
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

  return {
    hostKeys: {
      prepareFolder: createSshDir,
      generateKey: () => generateEd25519Key().private,
      formatFingerprint: formatKeyFingerprint,
    },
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
    openGuest: (caller, ask, use) =>
      clients.settleOpen(caller, async () => {
        const guest = await runtime.openGuest(toTarget(ask), {
          countAs: use.countAs,
          mode: 'wake',
          ...(ask.signal !== undefined && { signal: ask.signal }),
        });

        return { vmID: guest.imp.vmId, wokeMs: guest.wokeMs };
      }),
    openProgram: clients.openProgram,
    openDial: (caller, ask, target) =>
      clients.settleOpen(caller, () => runtime.openDial(ask.id, target, 'ssh', toTarget(ask))),
    openListener: (caller, ask, spec) =>
      clients.settleOpen(caller, () => runtime.openListener(ask.id, spec, null, toTarget(ask))),
    openAccept: (caller, ask, client) =>
      clients.settleOpen(caller, () =>
        runtime.openAccept(toTarget(ask), client.listenerID, client.id, 'ssh'),
      ),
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

function toTarget(ask: Ask): CheckedTarget {
  return {
    kind: 'resolved',
    imp: { id: ask.id, name: ask.id, project: null },
    ...(ask.by !== 'impd' && { by: ask.by }),
    ...(ask.signal !== undefined && { signal: ask.signal }),
  };
}
