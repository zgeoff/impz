import type { HostCall } from '../../api/types';
import type { Principal } from '../../platform/caller/types';

// A call that is through the credential check. It decides nothing about an imp, so a handler that
// asks it to fails the test.
export function buildStubHostCall(
  principal: Principal,
  signal: AbortSignal = new AbortController().signal,
): HostCall {
  const caller = {
    principal,
    ended: signal,
    access: {
      decideImp: refuseDecision,
      canSee: refuseDecision,
      isHostReader: refuseDecision,
      isHostManager: refuseDecision,
    },
  };

  return {
    caller,
    holder: 'test',
    signal,
    by: () => Promise.resolve(null),
    readCaller: () => Promise.resolve({ caller, nowMs: 0 }),
    recordImp: () => {},
    recordDetail: () => {},
    showImp: () => Promise.reject(new Error('This call shows no imp.')),
    answer: () => Promise.reject(new Error('This call answers with no operation.')),
  };
}

function refuseDecision(): never {
  throw new Error('This call decides nothing about an imp or the host.');
}
