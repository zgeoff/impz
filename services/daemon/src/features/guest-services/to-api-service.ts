import type { ServiceStatus } from '@impz/agent-protocol';
import { ServiceRestartSchema, ServiceStateSchema } from '@impz/api';
import type { Service } from '@impz/api';
import type { ServiceCalls } from './types';

export function toApiService(
  service: ServiceStatus,
  formatSignal: ServiceCalls['formatSignal'],
): Service {
  const def = service.def;
  const exit = service.lastExit;

  return {
    name: service.name,
    state: ServiceStateSchema.parse(service.state),
    pid: service.pid === undefined || service.pid === 0 ? null : service.pid,
    restarts: service.restarts,
    lastExit:
      exit === undefined
        ? null
        : {
            code: exit.code,
            signal: exit.signal === 0 ? null : formatSignal(exit.signal),
          },
    argv: [...(def?.argv ?? [])],
    envKeys: (def?.env ?? []).map((entry) => entry.split('=', 1)[0] ?? entry),
    cwd: def?.cwd ?? null,
    user: def?.user ?? null,
    restart: ServiceRestartSchema.parse(def?.restart ?? 'always'),
    source: def?.source === 'api' ? 'api' : 'image',

    root: service.root ?? true,
  };
}
