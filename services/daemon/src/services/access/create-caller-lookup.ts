import invariant from 'tiny-invariant';
import type { Authenticator } from './auth/types';
import { readCaller } from './read-caller';

type Lookup = Parameters<typeof readCaller>[1];

export function createCallerLookup<Facts>() {
  const waysIn: ((facts: Facts) => Authenticator)[] = [];
  let started = false;

  return {
    addWayIn: (build: (facts: Facts) => Authenticator) => {
      invariant(!started, 'Caller lookup has already started.');

      waysIn.push(build);
    },
    read: (request: Request, selection: Omit<Lookup, 'waysIn'>, facts: Facts) => {
      started = true;

      return readCaller(request, {
        ...selection,
        waysIn: selection.inProcess === null ? waysIn.map((build) => build(facts)) : [],
      });
    },
  };
}
