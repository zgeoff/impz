import { parseServeStatus } from '../../host-net/net/read-serve-ports';
import type { ServedServices } from '../../host-net/net/read-serve-ports';
import { runChecked } from '../../platform/process/run-command';

export interface ServiceServe {
  readonly readServed: () => Promise<ServedServices>;

  readonly writeServe: (service: string, target: string) => Promise<void>;

  readonly clearServe: (service: string) => Promise<void>;
}

export function listServeEntries(target: string): readonly string[] {
  return [`https:443 ${target}`, `http:80 ${target}`];
}

// An entry is the listener, such as https:443, then a mount other than /, then the target. A write
// sets only the / handlers of https:443 and http:80, so any entry beyond those two outlives it.
export function isExtraEntry(entry: string): boolean {
  const [listener, ...rest] = entry.split(' ');

  return rest.length > 1 || (listener !== 'https:443' && listener !== 'http:80');
}

export function readEntryTarget(entry: string): string {
  return entry.split(' ').at(-1) ?? '';
}

export function createServiceServe(
  run: (argv: readonly string[]) => Promise<string> = runChecked,
): ServiceServe {
  return {
    readServed: async () => {
      const json = await run(['tailscale', 'serve', 'status', '--json']);

      return parseServeStatus(json).services;
    },
    writeServe: async (service, target) => {
      // --service implies --bg: the config persists in tailscaled's state
      await run(['tailscale', 'serve', `--service=${service}`, '--http=80', target]);
      await run(['tailscale', 'serve', `--service=${service}`, '--https=443', target]);
    },
    clearServe: async (service) => {
      await run(['tailscale', 'serve', 'clear', service]);
    },
  };
}
