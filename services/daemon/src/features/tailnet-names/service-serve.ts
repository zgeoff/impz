// each service this host serves, with one `<scheme>:<port> <target>` entry per handler
export type ServedServices = ReadonlyMap<string, readonly string[]>;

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

const COMMAND_LIMIT_MS = 10_000;

interface ServeCommandOptions {
  readonly signal: AbortSignal;

  // written to the command's stdin; none leaves it closed
  readonly stdin?: string;
}

export function createServiceServe(
  run: (argv: readonly string[], options: ServeCommandOptions) => Promise<string>,
  parseServed: (json: string) => ServedServices,
): ServiceServe {
  // a tailscaled that hangs would hold up every later pass, and impd's stop
  const runLimited = (
    argv: readonly string[],
    options: Pick<ServeCommandOptions, 'stdin'> = {},
  ): Promise<string> => run(argv, { ...options, signal: AbortSignal.timeout(COMMAND_LIMIT_MS) });

  return {
    readServed: async () => {
      const json = await runLimited(['tailscale', 'serve', 'status', '--json']);

      return parseServed(json);
    },
    writeServe: async (service, socketPath) => {
      // set-config swaps the service's whole config in one change to tailscaled, so a failed write
      // leaves the old config, and no write leaves a part of the new one
      await runLimited(['tailscale', 'serve', 'set-config', `--service=${service}`, '/dev/stdin'], {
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
      await runLimited(['tailscale', 'serve', 'clear', service]);
    },
  };
}
