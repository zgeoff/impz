import { parseImpRef } from '@impz/api';
import { isRecord } from '@zgeoff/std';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { OpenGuest } from '../../core/uses/types';
import type { Ask } from '../../core/write-imp/ask';
import type {
  NamedImp,
  TunnelAccess,
  TunnelDeps,
  TunnelListenSpec,
  TunnelListener,
  TunnelStream,
} from './types';

interface GuestEnd {
  readonly vmID: string;

  // the guest's own ID for the listener, which another VM can give again
  readonly listenerID: string;
}

export function createTunnelAccess(deps: TunnelDeps): TunnelAccess {
  const listeners = new Map<string, GuestEnd>();

  const keepListener = (guest: OpenGuest, listener: TunnelListener): TunnelListener => {
    const id = crypto.randomUUID();

    listeners.set(id, { vmID: guest.vmID, listenerID: listener.id });

    return {
      ...listener,
      id,
      close: () => {
        listeners.delete(id);
        listener.close();
      },
    };
  };

  return (caller, signal) => {
    const by = deps.access.checkImp(caller, { scope: 'exec' });
    let imp: NamedImp | null = null;
    let startedAtMs = 0;

    const record = (procedure: string, reference: string, refusedWith: string | null) => {
      deps.access.recordCall({ procedure, caller, reference, imp, startedAtMs, refusedWith });
    };

    const openRecorded = async <T>(
      procedure: string,
      reference: string,
      open: () => Promise<T | Refused>,
    ): Promise<T | Refused> => {
      try {
        const opened = await open();

        if (isRefused(opened)) {
          record(procedure, reference, opened.code);

          return nameMissingImp(opened, reference);
        }

        record(procedure, reference, null);

        return opened;
      } catch (error) {
        record(procedure, reference, 'INTERNAL_SERVER_ERROR');
        throw error;
      }
    };

    // The use counts from before the wait for the imp, so idle sleep can't come in between.
    const openCounted = async (
      ask: Ask,
      mode: 'wake' | 'wait',
      open: (guest: OpenGuest) => Promise<TunnelStream | Refused>,
    ): Promise<TunnelStream | Refused> => {
      const guest = await deps.openGuest(caller, ask, { countAs: 'tunnel', mode });

      if (isRefused(guest)) {
        return guest;
      }

      try {
        const stream = await open(guest);

        if (isRefused(stream)) {
          guest.end();

          return stream;
        }

        return {
          ...stream,
          close: () => {
            guest.end();
            stream.close();
          },
        };
      } catch (error) {
        guest.end();
        throw error;
      }
    };

    return {
      recordRefusal: record,
      readImpID: async (reference) => {
        startedAtMs = deps.nowMs();

        const ref = parseImpRef(reference);
        const found = ref === null ? null : await deps.readImp(ref);

        imp = found;

        if (found === null) {
          return buildMissingImp(reference);
        }

        // The core answers for a claimed imp before it runs the check of an open. So the check runs
        // here first, or that answer would tell a caller of an imp that it can't see.
        const refused = await deps.checkStoredImp(found.id, by);

        return refused === null ? found.id : nameMissingImp(refused, reference);
      },
      openDial: (id, target, reference) => {
        const port = target.address.split(':').at(-1) ?? '';

        return openRecorded(`tunnel:${port}`, reference, () =>
          openCounted({ id, by, signal }, 'wake', (guest) => deps.guest.dial(guest, target)),
        );
      },
      openListener: (id, spec, reference) => {
        const where = 'port' in spec ? String(spec.port) : readListenPath(spec);

        return openRecorded(`reverse:${where}`, reference, async () => {
          const ask = { id, by, signal };

          const guest = await deps.openGuest(caller, ask, { countAs: null, mode: 'wake' });

          if (isRefused(guest)) {
            return guest;
          }

          try {
            const listener = await deps.guest.listen(guest, spec);

            return isRefused(listener) ? listener : keepListener(guest, listener);
          } finally {
            guest.end();
          }
        });
      },
      openAccept: async (id, listenerID, connection, reference) => {
        const ask: Ask = { id, by: reference === undefined ? 'impd' : by, signal };

        // "wait" never wakes, and lets a checkpoint that is under way end first
        const opened = await openCounted(ask, 'wait', (guest) => {
          const kept = listeners.get(listenerID);

          return kept?.vmID === guest.vmID
            ? deps.guest.accept(guest, kept.listenerID, connection)
            : Promise.resolve(
                buildRefused('NOT_FOUND', 'the listener is gone from this guest; listen again'),
              );
        });

        return isRefused(opened) && reference !== undefined
          ? nameMissingImp(opened, reference)
          : opened;
      },
    };
  };
}

// The core knows an imp by its ID. A caller reads the name that it gave, in the same words for an
// imp that is gone, hidden or was never there.
function nameMissingImp(refused: Refused, reference: string): Refused {
  return refused.code === 'NOT_FOUND' && isRecord(refused.data) && refused.data['kind'] === 'imp'
    ? buildMissingImp(reference)
    : refused;
}

function buildMissingImp(reference: string): Refused {
  return buildRefused('NOT_FOUND', `imp ${reference} not found`, { kind: 'imp', name: reference });
}

function readListenPath(spec: TunnelListenSpec): string {
  return spec.network === 'unix' ? (spec.path ?? 'auto') : spec.network;
}
