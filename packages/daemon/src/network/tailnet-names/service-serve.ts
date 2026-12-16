import { parseServeStatus } from '../../host-net/net/read-serve-ports';
import type { ServedServices } from '../../host-net/net/read-serve-ports';
import type { CommandOptions } from '../../platform/process/command-runner';
import { runChecked } from '../../platform/process/run-checked';

export interface ServiceServe {
  readonly readServed: () => Promise<ServedServices>;

  // replaces every handler of the service with HTTP on 80 and HTTPS on 443 to the socket
  readonly writeServe: (service: string, socketPath: string) => Promise<void>;

  readonly clearServe: (service: string) => Promise<void>;
}

export function listServeEntries(target: string): readonly string[] {
  return [`https:443 ${target}`, `http:80 ${target}`];
}

export function parseEntryTarget(entry: string): string {
  return entry.split(' ').at(-1) ?? '';
}

export function createServiceServe(
  run: (argv: readonly string[], options?: CommandOptions) => Promise<string> = runChecked,
): ServiceServe {
  return {
    readServed: async () => {
      const json = await run(['tailscale', 'serve', 'status', '--json']);

      return parseServeStatus(json).services;
    },
    writeServe: async (service, socketPath) => {
      // set-config swaps the service's whole config in one change to tailscaled, so a failed write
      // leaves the old config, and no write leaves a part of the new one
      await run(['tailscale', 'serve', 'set-config', `--service=${service}`, '/dev/stdin'], {
        stdin: JSON.stringify({
          version: '0.0.1',
          endpoints: {
            'tcp:80': `http://unix:${socketPath}`,
            'tcp:443': `https://unix:${socketPath}`,
          },
        }),
      });
    },
    clearServe: async (service) => {
      await run(['tailscale', 'serve', 'clear', service]);
    },
  };
}
