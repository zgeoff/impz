interface Connection {
  readonly impID: string;
  readonly slot: number;
  readonly cut: () => void;
}

// Every open request to an imp, by the slot it was sent to and whichever way it came in.
export function createConnections() {
  const open = new Map<Connection, Promise<void>>();

  return {
    // returns the call for when the request has ended
    addConnection: (connection: Connection): (() => void) => {
      const ended = Promise.withResolvers<void>();

      open.set(connection, ended.promise);

      return () => {
        open.delete(connection);
        ended.resolve();
      };
    },
    cutLease: async (lease: Pick<Connection, 'impID' | 'slot'>): Promise<void> => {
      const held = [...open].filter(
        ([connection]) => connection.impID === lease.impID && connection.slot === lease.slot,
      );

      for (const [connection] of held) {
        connection.cut();
      }

      await Promise.all(held.map(([, ended]) => ended));
    },
  };
}
