import invariant from 'tiny-invariant';
import type { StartTimer } from '../../platform/process/start-timer';
import type { LifeParts, LifeShares } from '../types';
import { createStartHooks } from './hooks/create-start-hooks';
import type { StartHookCalls } from './hooks/types';

// Where the parts of impd join an imp's life. The parts call the core, so they are made after it,
// and an imp starts only after they have joined.
export function createLifeParts(startTimer: StartTimer): LifeParts {
  const joined: { shares: (LifeShares & { readonly startHooks: StartHookCalls }) | null } = {
    shares: null,
  };

  const read = () => {
    invariant(joined.shares !== null, 'The parts join before an imp starts or stops');

    return joined.shares;
  };

  return {
    join: (shares) => {
      invariant(joined.shares === null, 'The parts join once');

      joined.shares = {
        ...shares,
        startHooks: createStartHooks({ parts: shares.startParts, startTimer }),
      };
    },
    startHooks: {
      requireStart: (imp, cancelled) => read().startHooks.requireStart(imp, cancelled),
      runAfterStart: (guest) => read().startHooks.runAfterStart(guest),
      runAfterSlotFreed: (lease) => read().startHooks.runAfterSlotFreed(lease),
    },
    readStopParts: () => read().stopParts,
    egress: {
      requirePolicy: (policy) => {
        read().egress.requirePolicy(policy);
      },
      writeNewPolicy: (...args) => read().egress.writeNewPolicy(...args),
    },
    inners: {
      forget: (id) => {
        read().forget(id);
      },
    },
    countSessions: (imp) => read().countSessions(imp),
    readLegacySessions: (vm) => read().readLegacySessions(vm),
  };
}
