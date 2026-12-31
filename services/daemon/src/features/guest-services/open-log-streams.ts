import type { LogCursor } from '@impz/agent-protocol';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { OpenGuest } from '../../core/uses/types';
import type { Ask } from '../../core/write-imp/ask';
import type { NamedStream } from './merge-log-streams';
import { readAskedImp } from './read-asked-imp';
import type { GuestDeps, ServiceCalls, ServiceLogsRequest } from './types';

interface LogStreamOptions {
  readonly ask: Ask;
  readonly request: Readonly<ServiceLogsRequest>;
  readonly cursors: ReadonlyMap<string, LogCursor>;
}

export async function openLogStreams(
  deps: Pick<GuestDeps, 'transact' | 'readImp' | 'guest'>,
  opened: OpenGuest,
  options: LogStreamOptions,
): Promise<readonly NamedStream[] | Refused> {
  const request = options.request;

  const services = await listServiceNames(deps.guest, opened, request);

  // the listing and each open wait for the guest, so the caller is checked again after each
  const asked = await readAskedImp(deps, options.ask);

  if (isRefused(asked)) {
    return asked;
  }

  const lines = countLinesPerService(request, services.length);
  const streams: NamedStream[] = [];

  try {
    for (const service of services) {
      const stream = await deps.guest.logs(opened, {
        service,
        lines,
        follow: request.follow,
        cursor: options.cursors.get(service),
      });

      if (isRefused(stream)) {
        stopStreams(streams);

        return stream;
      }

      streams.push({ service, stream });

      const still = await readAskedImp(deps, options.ask);

      if (isRefused(still)) {
        stopStreams(streams);

        return still;
      }
    }
  } catch (error) {
    stopStreams(streams);
    throw error;
  }

  return streams;
}

async function listServiceNames(
  guest: Pick<ServiceCalls, 'list'>,
  opened: OpenGuest,
  request: Readonly<ServiceLogsRequest>,
): Promise<string[]> {
  if (request.service !== undefined) {
    return [request.service];
  }

  const listed = await guest.list(opened);

  return listed.services.map((entry) => entry.name);
}

const MERGED_LINES = 10_000;

function countLinesPerService(request: Readonly<ServiceLogsRequest>, count: number): number {
  if (request.service !== undefined) {
    return request.lines;
  }

  return Math.min(request.lines, Math.floor(MERGED_LINES / Math.max(count, 1)));
}

export function stopStreams(streams: readonly NamedStream[]): void {
  for (const entry of streams) {
    entry.stream.close();
  }
}
