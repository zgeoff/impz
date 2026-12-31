import type { Service, ServiceList, ServiceLog } from '@impz/api';
import { match } from 'ts-pattern';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { OpenGuest } from '../../core/uses/types';
import type { Imp } from '../../core/write-imp/imp';
import { createLogDecoders } from './create-log-decoders';
import { mergeLogStreams } from './merge-log-streams';
import type { NamedStream } from './merge-log-streams';
import { openGuestToList } from './open-guest-to-list';
import { openLogStreams, stopStreams } from './open-log-streams';
import { lookAtGuest, readFollowedLogs } from './read-followed-logs';
import type { FollowControl } from './read-followed-logs';
import { stopOnReturn } from './stop-on-return';
import { toApiService } from './to-api-service';
import type { GuestDeps, ServiceAsk, ServiceCalls, ServiceLogsRequest } from './types';
import { watchImp } from './watch-imp';

type LogEvents = AsyncIteratorObject<ServiceLog, Refused | undefined, undefined>;

export interface ServiceReads {
  readonly listServices: (from: ServiceAsk) => Promise<ServiceList | Refused>;
  readonly openServiceLogs: (
    from: ServiceAsk,
    request: Readonly<ServiceLogsRequest>,
  ) => Promise<LogEvents | Refused>;
  readonly endLogFollows: () => void;
}

export interface ServiceReadDeps extends GuestDeps {
  // what the sleep of a sleeping imp saved; undefined when it saved no list
  readonly readSavedServices: (imp: Imp) => Promise<readonly Service[] | undefined>;
}

export function createServiceReads(deps: ServiceReadDeps): ServiceReads {
  const follows = new Set<FollowControl>();

  const restart = { started: false };

  const openTail = async (
    from: ServiceAsk,
    request: Readonly<ServiceLogsRequest>,
  ): Promise<LogEvents | Refused> => {
    const opened = await deps.openGuest(from.caller, from.ask, { countAs: 'exec', mode: 'wake' });

    if (isRefused(opened)) {
      return opened;
    }

    const streams = await openLogStreams(deps, opened, {
      ask: from.ask,
      request,
      cursors: new Map(),
    }).catch((error: unknown) => {
      opened.end();
      throw error;
    });

    if (isRefused(streams)) {
      opened.end();

      return streams;
    }

    return stopOnReturn(readLogs(streams), () => {
      stopStreams(streams);

      opened.end();
    });
  };

  const openFollow = async (
    from: ServiceAsk,
    request: Readonly<ServiceLogsRequest>,
  ): Promise<LogEvents | Refused> => {
    const found = await lookAtGuest(deps, from);

    if (isRefused(found)) {
      return found;
    }

    const streams =
      found.kind === 'away'
        ? []
        : await openLogStreams(deps, found.opened, {
            ask: from.ask,
            request,
            cursors: new Map(),
          });

    if (isRefused(streams)) {
      return streams;
    }

    const control = createFollowControl(deps, from);

    control.setStreams(streams);
    follows.add(control);

    return stopOnReturn(readFollowedLogs({ deps, restart }, from, request, control), () => {
      follows.delete(control);
      control.stop();
    });
  };

  return {
    listServices: async (from) => {
      const found = await openGuestToList(deps, from);

      if (isRefused(found)) {
        return found;
      }

      return match(found)
        .with({ kind: 'asleep' }, async (asleep) => {
          const saved = await deps.readSavedServices(asleep.imp);

          return { services: saved ?? [], recorded: saved !== undefined };
        })
        .with({ kind: 'open' }, (open) => listRunning(deps.guest, open.opened))
        .exhaustive();
    },
    openServiceLogs: (from, request) =>
      request.follow ? openFollow(from, request) : openTail(from, request),
    endLogFollows: () => {
      restart.started = true;

      for (const control of follows) {
        control.stop();
      }
    },
  };
}

async function* readLogs(
  streams: readonly NamedStream[],
): AsyncGenerator<ServiceLog, Refused | undefined, undefined> {
  const decoders = createLogDecoders();

  for await (const item of mergeLogStreams(streams, decoders)) {
    if (item.text !== '') {
      yield { type: 'log', service: item.service, text: item.text };
    }
  }

  yield* decoders.readRest();

  return undefined;
}

function createFollowControl(
  deps: Pick<GuestDeps, 'followImps' | 'clock'>,
  from: ServiceAsk,
): FollowControl {
  const abort = new AbortController();

  const watch = watchImp(deps, from.ask.id, abort.signal);
  let open: readonly NamedStream[] = [];

  const stop = () => {
    from.ask.signal?.removeEventListener('abort', stop);
    abort.abort();
    watch.end();

    stopStreams(open);
  };

  from.ask.signal?.addEventListener('abort', stop, { once: true });

  // a listener added to a signal that already aborted never runs
  if (from.ask.signal?.aborted === true) {
    stop();
  }

  return {
    readStreams: () => open,
    setStreams: (streams) => {
      open = streams;

      // the follow stopped while these streams opened
      if (abort.signal.aborted) {
        stopStreams(streams);
      }
    },
    signal: abort.signal,
    watch,
    stop,
  };
}

async function listRunning(
  guest: Pick<ServiceCalls, 'list' | 'formatSignal'>,
  opened: OpenGuest,
): Promise<ServiceList> {
  try {
    const listed = await guest.list(opened);

    return {
      services: listed.services.map((entry) => toApiService(entry, guest.formatSignal)),
      recorded: true,
    };
  } finally {
    opened.end();
  }
}
