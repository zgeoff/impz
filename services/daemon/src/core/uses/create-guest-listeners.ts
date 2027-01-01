import type { OpenGuest } from './types';

type ListeningGuest = Readonly<Pick<OpenGuest, 'id' | 'vmID'>>;

interface RegisteredListener {
  readonly impID: string;
  readonly vmID: string;
  readonly listenerID: string;
}

// An agent may reuse a listener ID after a restart. Publish a handle valid only
// while that listener lives, and look it up in the guest that won the turn.
export function createGuestListeners() {
  const listeners = new Map<string, RegisteredListener>();

  return {
    register: <T extends { readonly id: string; readonly close: () => void }>(
      guest: ListeningGuest,
      listener: T,
    ) => {
      const id = crypto.randomUUID();

      listeners.set(id, { impID: guest.id, vmID: guest.vmID, listenerID: listener.id });

      return {
        ...listener,
        id,
        close: () => {
          if (listeners.delete(id)) {
            listener.close();
          }
        },
      };
    },

    // the guest's own ID for the listener; null once the listener or its VM is gone
    findListenerID: (guest: ListeningGuest, id: string): string | null => {
      const entry = listeners.get(id);

      return entry?.impID === guest.id && entry.vmID === guest.vmID ? entry.listenerID : null;
    },
  };
}
