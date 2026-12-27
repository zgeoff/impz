interface Guest {
  readonly id: string;
  readonly vmId: string | null;
}

// An agent may reuse a listener ID after a restart. Publish a handle valid only
// while that listener lives, and look it up in the guest that won the turn.
export function createGuestListeners() {
  const listeners = new Map<
    string,
    { readonly impId: string; readonly vmId: string | null; readonly listenerId: string }
  >();

  return {
    register: <T extends { readonly id: string; readonly close: () => void }>(
      guest: Guest,
      listener: T,
    ) => {
      const id = crypto.randomUUID();

      listeners.set(id, { impId: guest.id, vmId: guest.vmId, listenerId: listener.id });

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
    requireListener: (guest: Guest, id: string) => {
      const entry = listeners.get(id);

      if (entry === undefined || entry.impId !== guest.id || entry.vmId !== guest.vmId) {
        throw new Error('the listener is gone from this guest');
      }

      return entry.listenerId;
    },
  };
}
