import { toRefusalError } from '@impz/daemon/host/api/to-refusal-error';
import { isRefused } from '@impz/daemon/host/core/refused';
import type { Refused } from '@impz/daemon/host/core/refused';
import type { ImpCommands, ThrowingCommands } from './types';

// The commands on an imp, for a test that only needs them done: one that impd refuses throws, so no
// test goes on with an imp that isn't in the state it asked for.
export function buildThrowingCommands(imps: ImpCommands): ThrowingCommands {
  return {
    destroyImp: makeThrowingCall(imps.destroyImp),
    listImps: makeThrowingCall(imps.listImps),
    openGuest: makeThrowingCall(imps.openGuest),
    readImp: makeThrowingCall(imps.readImp),
    resizeDisk: makeThrowingCall(imps.resizeDisk),
    sleepImp: makeThrowingCall(imps.sleepImp),
    startImp: makeThrowingCall(imps.startImp),
    stopImp: makeThrowingCall(imps.stopImp),
    updateImp: makeThrowingCall(imps.updateImp),
    wakeImp: makeThrowingCall(imps.wakeImp),
  };
}

function makeThrowingCall<Args extends readonly unknown[], T>(
  call: (...args: Args) => Promise<T | Refused>,
): (...args: Args) => Promise<T> {
  return async (...args) => {
    const answer = await call(...args);

    if (isRefused(answer)) {
      throw toRefusalError(answer);
    }

    return answer;
  };
}
