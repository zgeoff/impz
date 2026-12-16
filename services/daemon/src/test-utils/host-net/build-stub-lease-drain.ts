import type { LeaseDrain, SlotLease } from '../../host-net/leases/types';

interface StubLeaseDrain extends LeaseDrain {
  calls: number;
  readonly leases: SlotLease[];
}

// A drain that counts its calls, keeps each lease it was called with, and answers each call with
// `run`.
export function buildStubLeaseDrain(
  name: string,
  run: () => Promise<void> = () => Promise.resolve(),
): StubLeaseDrain {
  const drain: StubLeaseDrain = {
    name,
    calls: 0,
    leases: [],
    drain: (lease) => {
      drain.calls += 1;

      drain.leases.push(lease);

      return run();
    },
  };

  return drain;
}
