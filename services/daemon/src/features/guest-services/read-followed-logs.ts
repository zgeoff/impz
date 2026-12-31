import type { LogCursor } from '@impz/agent-protocol';
import type { ImpState, ServiceLog } from '@impz/api';
import { toSettledResult } from '@zgeoff/std';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { OpenGuest } from '../../core/uses/types';
import { createLogDecoders } from './create-log-decoders';
import { mergeLogStreams } from './merge-log-streams';
import type { NamedStream } from './merge-log-streams';
import { openLogStreams, stopStreams } from './open-log-streams';
import { readAskedImp } from './read-asked-imp';
import type { GuestDeps, ServiceAsk, ServiceLogsRequest } from './types';
import type { ImpWatch } from './watch-imp';

export interface FollowControl {
  readonly readStreams: () => readonly NamedStream[];
  readonly setStreams: (streams: readonly NamedStream[]) => void;
  readonly signal: AbortSignal;
  readonly watch: ImpWatch;
  readonly stop: () => void;
}

export interface FollowContext {
  readonly deps: GuestDeps;
  readonly restart: { readonly started: boolean };
}

// The end of a change that has the imp isn't in its row, so a follow without a guest looks again on
// a timer too.
const FOLLOW_RECHECK_MS = 5000;
const FOLLOW_RETRY_MS = 500;
const FOLLOW_OPEN_TRIES = 5;

export async function* readFollowedLogs(
  context: FollowContext,
  from: ServiceAsk,
  request: Readonly<ServiceLogsRequest>,
  control: FollowControl,
): AsyncGenerator<ServiceLog, Refused | undefined, undefined> {
  const deps = context.deps;
  const signal = control.signal;
  const watch = control.watch;

  const cursors = new Map<string, LogCursor>();

  const decoders = createLogDecoders();
  let said: ImpState | null = null;
  let failures = 0;

  for (;;) {
    if (control.readStreams().length === 0) {
      watch.reset();

      const look = await toSettledResult(lookAtGuest(deps, from));

      if (signal.aborted) {
        break;
      }

      if (look.status === 'rejected') {
        throw look.reason;
      }

      const found = look.value;

      if (isRefused(found)) {
        return found;
      }

      if (found.kind === 'away') {
        const state = found.state;

        failures = 0;

        if (said === null || (state !== said && state !== 'running')) {
          said = state;
          yield { type: 'sleeping', state };
        }

        const waitMs = state === 'running' ? FOLLOW_RETRY_MS : FOLLOW_RECHECK_MS;

        await watch.waitForChange(waitMs);

        continue;
      }

      const opening = await toSettledResult(
        openLogStreams(deps, found.opened, { ask: from.ask, request, cursors }),
      );

      const streams = opening.status === 'rejected' ? undefined : opening.value;

      if (streams === undefined || isRefused(streams)) {
        failures += 1;

        if (failures < FOLLOW_OPEN_TRIES) {
          await watch.pause(FOLLOW_RETRY_MS);

          continue;
        }

        if (opening.status === 'rejected') {
          throw opening.reason;
        }

        return streams;
      }

      control.setStreams(streams);

      failures = 0;
    }

    if (said !== null) {
      said = null;
      yield { type: 'awake' };
    }

    try {
      for await (const item of mergeLogStreams(control.readStreams(), decoders)) {
        // a closed stream still hands out what it had read, which isn't for a caller that has gone
        if (from.ask.signal?.aborted === true) {
          break;
        }

        if (item.chunk.kind === 'cursor') {
          cursors.set(item.service, item.chunk.cursor);
        } else if (item.text !== '') {
          yield { type: 'log', service: item.service, text: item.text };
        }
      }
    } catch {
      // The connection drops when the VM sleeps or stops.
    }

    stopStreams(control.readStreams());

    control.setStreams([]);

    if (signal.aborted) {
      break;
    }

    watch.reset();

    await watch.waitForChange(FOLLOW_RETRY_MS);
  }

  // a removed credential ends the follow, and the check says so
  if (from.ask.signal?.aborted === true) {
    const asked = await readAskedImp(deps, from.ask);

    if (isRefused(asked)) {
      return asked;
    }
  }

  yield* decoders.readRest();

  if (context.restart.started) {
    yield { type: 'restarting' };
  }

  return undefined;
}

type GuestLook =
  | { readonly kind: 'open'; readonly opened: OpenGuest }
  | { readonly kind: 'away'; readonly state: ImpState };

export async function lookAtGuest(
  deps: Pick<GuestDeps, 'openGuest' | 'transact' | 'readImp'>,
  from: ServiceAsk,
): Promise<GuestLook | Refused> {
  const opened = await deps.openGuest(from.caller, from.ask, { countAs: null, mode: 'now' });

  if (!isRefused(opened)) {
    // nothing is counted, and the streams end with the VM
    opened.end();

    return { kind: 'open', opened };
  }

  if (opened.code !== 'BUSY' && opened.code !== 'INVALID_STATE') {
    return opened;
  }

  const imp = await readAskedImp(deps, from.ask);

  return isRefused(imp) ? imp : { kind: 'away', state: imp.state };
}
