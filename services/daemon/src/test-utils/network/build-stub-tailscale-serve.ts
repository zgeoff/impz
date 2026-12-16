import * as z from 'zod';
import type { CommandOptions, CommandResult } from '../../platform/process/command-runner';
import { runChecked } from '../../platform/process/run-checked';

type StubServiceConfig = Map<
  number,
  { readonly scheme: 'http' | 'https'; readonly mounts: Map<string, string> }
>;

interface StubTailscaleServeOptions {
  readonly tailnet?: string;
}

// the services configuration file of tailscale serve set-config, for one service
const ServiceConfigFileSchema = z
  .object({ version: z.literal('0.0.1'), endpoints: z.record(z.string(), z.string()) })
  .strict();

export function buildStubTailscaleServe(options: Readonly<StubTailscaleServeOptions> = {}) {
  const tailnet = options.tailnet ?? 'tail1234.ts.net';

  const nodePorts = new Set<number>();
  const services = new Map<string, StubServiceConfig>();

  const calls: (readonly string[])[] = [];
  const failures: string[] = [];
  const writeFailure: { allowed: number; stderr: string | null } = { allowed: 0, stderr: null };

  const renderStatus = (): string => {
    const tcp = Object.fromEntries([...nodePorts].map((port) => [String(port), { HTTPS: true }]));

    const rendered = Object.fromEntries(
      [...services].map(([service, ports]) => {
        const host = service.replace(/^svc:/v, '');

        return [
          service,
          {
            TCP: Object.fromEntries(
              [...ports].map(([port, entry]) => [
                String(port),
                entry.scheme === 'https' ? { HTTPS: true } : { HTTP: true },
              ]),
            ),
            Web: Object.fromEntries(
              [...ports].map(([port, entry]) => [
                `${host}.${tailnet}:${String(port)}`,
                {
                  Handlers: Object.fromEntries(
                    [...entry.mounts].map(([mount, target]) => [mount, { Proxy: target }]),
                  ),
                },
              ]),
            ),
          },
        ];
      }),
    );

    const status = {
      ...(nodePorts.size > 0 && { TCP: tcp }),
      ...(services.size > 0 && { Services: rendered }),
    };

    return `${JSON.stringify(status, null, 2)}\n`;
  };

  const runServe = (argv: readonly string[], stdin: string | undefined): CommandResult => {
    const [binary, verb, ...rest] = argv;

    if (binary !== 'tailscale' || verb !== 'serve') {
      return { exitCode: 1, stdout: '', stderr: `unknown command: ${argv.join(' ')}` };
    }

    if (rest.join(' ') === 'status --json') {
      return { exitCode: 0, stdout: renderStatus(), stderr: '' };
    }

    if (writeFailure.stderr !== null) {
      if (writeFailure.allowed === 0) {
        return { exitCode: 1, stdout: '', stderr: writeFailure.stderr };
      }

      writeFailure.allowed -= 1;
    }

    if (rest[0] === 'set-config') {
      return runSetConfig(rest, stdin);
    }

    if (rest[0] === 'clear' && rest.length === 2 && rest[1] !== undefined) {
      services.delete(rest[1]);

      return { exitCode: 0, stdout: '', stderr: '' };
    }

    // an optional --set-path=<mount> flag comes before the target, as tailscale serve takes it
    const [serviceFlag = '', portFlag = '', ...tail] = rest;
    const target = tail.at(-1);

    const mount =
      tail.length === 2 ? /^--set-path=(?<path>\/.*)$/v.exec(tail[0] ?? '')?.groups?.['path'] : '/';

    const service = /^--service=(?<name>svc:.+)$/v.exec(serviceFlag)?.groups?.['name'];
    const port = /^--(?<scheme>https?)=(?<port>\d+)$/v.exec(portFlag)?.groups;

    if (
      service === undefined ||
      port === undefined ||
      target === undefined ||
      mount === undefined ||
      tail.length > 2
    ) {
      return { exitCode: 1, stdout: '', stderr: `unknown command: ${argv.join(' ')}` };
    }

    const ports: StubServiceConfig = services.get(service) ?? new Map();
    const portNumber = Number(port['port']);
    const mounts = ports.get(portNumber)?.mounts ?? new Map<string, string>();

    mounts.set(mount, target);
    ports.set(portNumber, { scheme: port['scheme'] === 'https' ? 'https' : 'http', mounts });
    services.set(service, ports);

    return { exitCode: 0, stdout: '', stderr: '' };
  };

  // set-config replaces every handler of the service in one change, as tailscaled does
  const runSetConfig = (rest: readonly string[], stdin: string | undefined): CommandResult => {
    const [, serviceFlag = '', file] = rest;
    const service = /^--service=(?<name>svc:.+)$/v.exec(serviceFlag)?.groups?.['name'];
    const parsed = ServiceConfigFileSchema.safeParse(JSON.parse(stdin ?? 'null'));

    if (service === undefined || file !== '/dev/stdin' || rest.length !== 3 || !parsed.success) {
      return { exitCode: 1, stdout: '', stderr: `unknown command: ${rest.join(' ')}` };
    }

    const ports: StubServiceConfig = new Map();

    for (const [listener, handler] of Object.entries(parsed.data.endpoints)) {
      const port = /^tcp:(?<port>\d+)$/v.exec(listener)?.groups?.['port'];
      const target = /^(?<scheme>https?):\/\/(?<destination>.+)$/v.exec(handler)?.groups;

      if (port === undefined || target === undefined) {
        return { exitCode: 1, stdout: '', stderr: `unknown endpoint: ${listener} ${handler}` };
      }

      const scheme = target['scheme'] === 'https' ? 'https' : 'http';
      const destination = target['destination'] ?? '';
      const proxy = destination.startsWith('unix:') ? destination : `${scheme}://${destination}`;

      ports.set(Number(port), { scheme, mounts: new Map([['/', proxy]]) });
    }

    services.set(service, ports);

    return { exitCode: 0, stdout: '', stderr: '' };
  };

  const run = (
    argv: readonly string[],
    runOptions: CommandOptions = {},
  ): Promise<CommandResult> => {
    calls.push([...argv]);

    const failure = failures.shift();

    if (failure !== undefined) {
      return Promise.resolve({ exitCode: 1, stdout: '', stderr: failure });
    }

    return Promise.resolve(runServe(argv, runOptions.stdin));
  };

  return {
    run,
    calls,
    runChecked: (argv: readonly string[], runOptions: CommandOptions = {}): Promise<string> =>
      runChecked(argv, runOptions, run),

    holdPort: (port: number): void => {
      nodePorts.add(port);
    },

    failNext: (stderr: string): void => {
      failures.push(stderr);
    },

    // every call that changes the config fails once `allowed` of them have succeeded
    failWritesAfter: (allowed: number, stderr: string): void => {
      writeFailure.allowed = allowed;
      writeFailure.stderr = stderr;
    },
  };
}
