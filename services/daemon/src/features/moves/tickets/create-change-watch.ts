import type { TicketDeps } from './types';

type Transact = TicketDeps['transact'];

export interface ChangeWatch {
  readonly transact: Transact;

  // calls back after each transaction of this feature until it is unsubscribed
  readonly onChange: (wake: () => void) => () => void;
}

// Lets a call wait for a ticket: only this feature changes one, and only through this transact.
export function createChangeWatch(transact: Transact): ChangeWatch {
  const wakes = new Set<() => void>();

  return {
    transact: async (work) => {
      try {
        return await transact(work);
      } finally {
        for (const wake of wakes) {
          wake();
        }
      }
    },
    onChange: (wake) => {
      wakes.add(wake);

      return () => {
        wakes.delete(wake);
      };
    },
  };
}
