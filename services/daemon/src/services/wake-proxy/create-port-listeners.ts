import { formatHostLabel, formatImpRef } from '@impz/api';
import type { FailedPort } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { Logger } from '@logtape/logtape';
import type { Imp } from '../../core/write-imp/imp';
import { createSemaphore } from '../../platform/process/semaphore';
import type { ProxyServer } from './types';

interface OwnPort {
  readonly id: string;
  readonly slot: number;
  readonly label: string;
  readonly ref: string;
}

interface PortListenersDeps {
  readonly portOfSlot: (slot: number) => number;
  readonly startServer: (port: number, owner: OwnPort) => ProxyServer;
  readonly logger: Pick<Logger, 'warning'>;
}

// The port that each imp has of its own. One queue runs the changes, so a close always ends before
// the next open of the same port.
export function createPortListeners(deps: PortListenersDeps) {
  const queue = createSemaphore(1);

  const wanted = new Map<string, OwnPort>();
  const open = new Map<string, { readonly owner: OwnPort; readonly server: ProxyServer }>();
  const failed = new Map<string, FailedPort & { readonly slot: number }>();

  const state = { isServing: false };

  const stopPort = async (id: string): Promise<void> => {
    const listener = open.get(id);

    open.delete(id);

    await listener?.server.stop(true);
  };

  const startPort = (owner: OwnPort): void => {
    if (!state.isServing || open.has(owner.id)) {
      return;
    }

    const port = deps.portOfSlot(owner.slot);

    try {
      open.set(owner.id, { owner, server: deps.startServer(port, owner) });
      failed.delete(owner.id);
    } catch (error) {
      const reason = getErrorMessage(error);

      if (failed.get(owner.id)?.slot !== owner.slot) {
        deps.logger.warning('cannot listen on :{port} for {name}: {error}', {
          port: String(port),
          name: owner.ref,
          error: reason,
        });
      }

      failed.set(owner.id, { port, imp: owner.ref, error: reason, slot: owner.slot });
    }
  };

  const runSync = async (): Promise<void> => {
    for (const [id, listener] of open) {
      if (!isSamePort(wanted.get(id), listener.owner)) {
        await stopPort(id);
      }
    }

    for (const id of failed.keys()) {
      if (!wanted.has(id)) {
        failed.delete(id);
      }
    }

    for (const owner of wanted.values()) {
      startPort(owner);
    }
  };

  return {
    // An imp that takes another label and goes back within one turn of the queue still loses the
    // connections that it had under the first.
    followImp: async (id: string, imp: Imp | null): Promise<void> => {
      const last = wanted.get(id);
      const next = imp === null ? undefined : toOwnPort(imp);

      if (isSamePort(last, next)) {
        return;
      }

      if (next === undefined) {
        wanted.delete(id);
      } else {
        wanted.set(id, next);
      }

      if (!state.isServing) {
        return;
      }

      await queue.run(async () => {
        await stopPort(id);

        const owner = wanted.get(id);

        if (owner === undefined) {
          failed.delete(id);
        } else {
          startPort(owner);
        }
      });
    },
    syncPorts: (imps: readonly Imp[]): Promise<void> => {
      wanted.clear();

      for (const imp of imps) {
        wanted.set(imp.id, toOwnPort(imp));
      }

      return queue.run(runSync);
    },
    openPorts: (): Promise<void> => {
      state.isServing = true;

      return queue.run(runSync);
    },
    closePorts: (): Promise<void> => {
      state.isServing = false;

      return queue.run(async () => {
        await Promise.all([...open.keys()].map((id) => stopPort(id)));
      });
    },
    readPort: (id: string): number | null => open.get(id)?.server.port ?? null,
    listFailures: (): FailedPort[] =>
      [...failed.values()].map((failure) => ({
        port: failure.port,
        imp: failure.imp,
        error: failure.error,
      })),
  };
}

function isSamePort(first: OwnPort | undefined, second: OwnPort | undefined): boolean {
  return first?.slot === second?.slot && first?.label === second?.label;
}

function toOwnPort(imp: Imp): OwnPort {
  return { id: imp.id, slot: imp.slot, label: formatHostLabel(imp), ref: formatImpRef(imp) };
}
