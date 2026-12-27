import { AsyncLocalStorage } from 'node:async_hooks';
import type { Owner } from '@impz/daemon/host/core/imp';
import { isRefused } from '@impz/daemon/host/core/refused';
import type { Refused } from '@impz/daemon/host/core/refused';
import type { Begun, Operations } from '../core';
import type { Turns } from './create-turns';

// answering a caller with the first operation that its work stores
export interface Beginner {
  readonly begin: Operations['begin'];

  // for the row of an operation that is being stored: who asked; null outside "begin"
  readonly readStarter: () => Owner | null;

  // the core calls it after the commit that stored an operation, wherever that happens
  readonly noteStored: (operationID: string) => void;

  // For work on another imp, such as the sleep of one that makes room: "begin" doesn't hear of it,
  // and nobody asked for it.
  readonly runApart: <T>(work: () => T) => T;
}

interface Listening {
  readonly startedBy: Owner | null;
  readonly note: (operationID: string) => void;
}

export function createBeginner(turns: Pick<Turns, 'requireOutside'>): Beginner {
  const listening = new AsyncLocalStorage<Listening>();

  const begin = async <T>(
    startedBy: Owner | null,
    work: () => Promise<T | Refused>,
  ): Promise<Begun<T> | Refused> => {
    turns.requireOutside();

    const stored = Promise.withResolvers<string>();
    const ended = listening.run({ startedBy, note: stored.resolve }, work);
    const waitForStored = async () => ({ operationID: await stored.promise }) as const;
    const waitForAnswer = async () => ({ answer: await ended }) as const;

    const first = await Promise.race([waitForStored(), waitForAnswer()]);

    if ('operationID' in first) {
      return { operationID: first.operationID, ended };
    }

    return isRefused(first.answer) ? first.answer : { operationID: null, ended };
  };

  return {
    begin,
    noteStored: (operationID) => listening.getStore()?.note(operationID),
    readStarter: () => listening.getStore()?.startedBy ?? null,
    runApart: (work) => listening.exit(work),
  };
}
