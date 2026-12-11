import { readFileSync } from 'node:fs';
import {
  HostKeySchema,
  TrustedHostNameSchema,
  TrustedHostSchema,
  readHostKeyThumbprint,
} from '@impz/api';
import type { HostKey } from '@impz/api';
import { ORPCError, readErrorStatus, requireFeatures } from '@impz/client';
import { jsonArg } from '../args/name-arg';
import type { CommandIO } from '../cli/command-io';
import { defineCommand, defineGroup } from '../cli/define-command';
import { runAction } from '../cli/run-action';
import { UsageError } from '../cli/usage-error';
import { isHttpUrl } from '../config/cli-config';
import { createImpClient } from '../config/create-imp-client';
import { checkHostName, readHostConfig, writeHostConfig } from '../config/read-host-config';
import type { HostConfig } from '../config/read-host-config';
import { formatJson, formatOutput, formatTable, formatTrustedHosts } from '../output/format-output';
import { buildTokenTerminal, readToken } from '../prompts/read-token';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

interface LoginOptions {
  readonly url: string;
  readonly name: string | null;
  readonly verify: boolean;
  readonly readToken: () => Promise<string>;
}

export const loginCommand = defineCommand({
  name: 'login',
  description: 'Save an impd and its token, and make it the current host',
  args: {
    url: {
      type: 'positional',
      description: 'impd URL, e.g. https://imp.example.ts.net',
      required: true,
    },
    name: { type: 'string', description: "host name (default: the URL's first label)" },
    verify: {
      type: 'boolean',
      negatable: true,
      description: 'check the token with impd first (--no-verify skips it)',
      default: true,
    },
  },
  run: async (ctx) => {
    const io = ctx.extensions.impz.io;

    const name = await runLogin(io, {
      url: ctx.values.url,
      name: ctx.values.name ?? null,
      verify: ctx.values.verify,
      readToken: () => readToken('token: ', buildTokenTerminal(io)),
    });

    io.print(`logged in to ${ctx.values.url} as ${name}, now the current host`);
  },
});

const lsCommand = defineCommand({
  name: 'ls',
  description: 'List saved hosts; * marks the current one',
  args: { json: jsonArg },
  run: (ctx) => {
    ctx.extensions.impz.io.print(
      formatHosts(
        readHostConfig(ctx.extensions.impz.io.env, ctx.extensions.impz.io.printError),
        ctx.values.json === true,
      ),
    );
  },
});

const useCommand = defineCommand({
  name: 'use',
  description: 'Make a saved host the current one',
  args: { name: { type: 'positional', description: 'host name', required: true } },
  run: (ctx) => {
    const io = ctx.extensions.impz.io;
    const config = readHostConfig(io.env, io.printError);
    const name = requireHost(config, ctx.values.name);

    writeHostConfig(io.env, { ...config, current: name }, io.printError);
  },
});

const rmCommand = defineCommand({
  name: 'rm',
  description: 'Forget a saved host and its token',
  args: { name: { type: 'positional', description: 'host name', required: true } },
  run: (ctx) => {
    const io = ctx.extensions.impz.io;
    const config = readHostConfig(io.env, io.printError);
    const name = requireHost(config, ctx.values.name);
    const hosts = Object.fromEntries(Object.entries(config.hosts).filter(([key]) => key !== name));

    writeHostConfig(
      io.env,
      { current: config.current === name ? null : config.current, hosts },
      io.printError,
    );
  },
});

const keyCommand = defineCommand({
  name: 'key',
  description: "Print this host's public key document, for another host to trust (impz host trust)",
  args: { json: jsonArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      await requireFeatures(client, { hostTrust: 'print no key' });

      const answer = await client.hosts.readKey();

      ctx.extensions.impz.io.printError(
        `impz: issuer ${answer.issuer}, thumbprint ${answer.thumbprint}`,
      );

      const shown = ctx.values.json === true ? answer : answer.key;

      ctx.extensions.impz.io.print(formatJson(shown));
    }),
});

const trustCommand = defineCommand({
  name: 'trust',
  description:
    'Trust a host by its key document; compare the thumbprint it prints with the one on that host',
  args: {
    name: {
      type: 'positional',
      description: 'a name for the host, such as cobalt',
      required: true,
    },
    key: {
      type: 'string',
      description: "the host's key document from impz host key: a file, or - for stdin",
      required: true,
    },
    url: {
      type: 'string',
      description:
        "where a move to this host goes: its impd's tailnet address, such as http://100.64.0.7:7070",
    },
    grants: {
      type: 'boolean',
      description:
        'keep the grants of an imp that this host moves here over a set, by secret name (default: keep none)',
    },
    json: jsonArg,
  },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      await requireFeatures(client, {
        hostTrust: 'trust no host',
        ...(ctx.values.grants === true && {
          trustGrants: 'refuse --grants unread and trust the host without it',
        }),
      });

      const io = ctx.extensions.impz.io;
      const name = parseTrustedHostName(ctx.values.name);
      const text = ctx.values.key === '-' ? await io.readStdin() : readKeyFile(ctx.values.key);
      const source = ctx.values.key === '-' ? 'stdin' : ctx.values.key;
      const key = parseKeyDocument(text, source);

      const thumbprint = await readHostKeyThumbprint(key);

      io.printError(
        [
          `impz: trusting ${name}`,
          `  issuer      ${key.kid}`,
          `  thumbprint  ${thumbprint}`,
          '  compare both with impz host key on that host',
        ].join('\n'),
      );

      const answer = await client.hosts.trust({
        name,
        key,
        ...(ctx.values.url !== undefined && { url: ctx.values.url }),
        ...(ctx.values.grants === true && { isGrantsKept: true }),
      });

      const trusted = TrustedHostSchema.parse(answer);
      const shown = ctx.values.json === true ? formatJson(trusted) : formatTrustedHosts([trusted]);

      io.print(shown);
    }),
});

const untrustCommand = defineCommand({
  name: 'untrust',
  description: 'Stop trusting a host',
  args: {
    name: { type: 'positional', description: 'the name of the host', required: true },
    json: jsonArg,
  },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      await requireFeatures(client, { hostTrust: 'untrust no host' });

      const name = parseTrustedHostName(ctx.values.name);

      const answer = await client.hosts.untrust({ name });

      if (ctx.values.json === true) {
        ctx.extensions.impz.io.print(formatJson(answer));
      }
    }),
});

const trustedCommand = defineCommand({
  name: 'trusted',
  description: 'List the hosts this host trusts, with the thumbprint of each key',
  args: { json: jsonArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      await requireFeatures(client, { hostTrust: 'list no trusted host' });

      // an older impd omits a field the schema defaults, such as isGrantsKept
      const listed = await client.hosts.list();

      const hosts = listed.map((host) => TrustedHostSchema.parse(host));

      ctx.extensions.impz.io.print(formatOutput(hosts, ctx.values.json, formatTrustedHosts));
    }),
});

export const hostCommand = defineGroup({
  name: 'host',
  description: 'Manage saved impd hosts (see also impz login)',
  subCommands: {
    ls: lsCommand,
    use: useCommand,
    rm: rmCommand,
    key: keyCommand,
    trust: trustCommand,
    untrust: untrustCommand,
    trusted: trustedCommand,
  },
});

export const hostsCommand = defineCommand({
  name: 'hosts',
  description: 'List saved hosts (impz host ls)',
  args: { json: jsonArg },
  run: (ctx) => {
    ctx.extensions.impz.io.print(
      formatHosts(
        readHostConfig(ctx.extensions.impz.io.env, ctx.extensions.impz.io.printError),
        ctx.values.json === true,
      ),
    );
  },
});

async function runLogin(io: CommandIO, options: LoginOptions): Promise<string> {
  if (!isHttpUrl(options.url)) {
    throw new UsageError(`not an http(s) URL: ${options.url}`);
  }

  const url = new URL(options.url);

  const name = checkHostName(options.name ?? url.hostname.split('.')[0] ?? '');

  readHostConfig(io.env, io.printError);

  if (url.protocol === 'http:' && !LOOPBACK.has(url.hostname)) {
    io.printError(
      `impz: warning: ${options.url} is plain http; the token crosses the network unencrypted`,
    );
  }

  const token = await options.readToken();

  if (token === '') {
    throw new UsageError('no token given; nothing saved');
  }

  if (options.verify) {
    await verifyToken(options.url, token);
  }

  // read again after the prompt; two logins at the same moment can still
  // lose one host, as the config has no lock
  const config = readHostConfig(io.env, io.printError);

  writeHostConfig(
    io.env,
    { current: name, hosts: { ...config.hosts, [name]: { url: options.url, token } } },
    io.printError,
  );

  return name;
}

// the hosts output ends up in terminals, logs and screenshots, so it shows
// only whether a token is saved
function formatHosts(config: HostConfig, json: boolean): string {
  const hosts = Object.entries(config.hosts).map(([name, host]) => ({
    name,
    url: host.url,
    current: name === config.current,
    hasToken: host.token !== null,
  }));

  if (json) {
    return formatJson(hosts);
  }

  return formatTable(
    ['', 'NAME', 'URL', 'TOKEN'],
    hosts.map((host) => [
      host.current ? '*' : '',
      host.name,
      host.url,
      host.hasToken ? 'saved' : 'none',
    ]),
  );
}

async function verifyToken(url: string, token: string): Promise<void> {
  try {
    await createImpClient({ url, token }).system.info();
  } catch (error) {
    if (error instanceof ORPCError && readErrorStatus(error) === 401) {
      throw new Error(`${url} refused the token; nothing saved`, { cause: error });
    }

    const reason = error instanceof Error ? error.message : String(error);

    throw new Error(`cannot check the token with ${url}: ${reason}; nothing saved`, {
      cause: error,
    });
  }
}

function requireHost(config: HostConfig, name: string): string {
  if (config.hosts[name] === undefined) {
    throw new UsageError(`no saved host ${name} (see impz host ls)`);
  }

  return name;
}

function parseTrustedHostName(name: string): string {
  const parsed = TrustedHostNameSchema.safeParse(name);

  if (!parsed.success) {
    throw new UsageError(`host name ${name}: ${parsed.error.issues[0]?.message ?? 'not valid'}`);
  }

  return parsed.data;
}

function readKeyFile(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);

    throw new UsageError(`cannot read the key document ${path}: ${reason}`, { cause: error });
  }
}

// the document is checked here, as impd checks it, so the thumbprint on stderr is the one of the
// exact key that impd is sent
function parseKeyDocument(text: string, source: string): HostKey {
  let document: unknown;

  try {
    document = JSON.parse(text);
  } catch {
    throw new UsageError(`${source} is not a JSON key document`);
  }

  const parsed = HostKeySchema.safeParse(document);

  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) =>
      issue.path.length === 0 ? issue.message : `${issue.path.join('.')}: ${issue.message}`,
    );

    throw new UsageError(`${source} is not a host key document (${issues.join('; ')})`);
  }

  return parsed.data;
}
