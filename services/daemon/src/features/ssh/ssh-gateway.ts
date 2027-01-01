import { createServer } from 'node:net';
import type { Socket } from 'node:net';
import { parseImpRef } from '@impz/api';
import { Server } from 'ssh2';
import type { AuthContext, ClientInfo, Connection } from 'ssh2';
import { P, match } from 'ts-pattern';
import { createAgentForwarding } from './agent-forwarding';
import { createLoginCalls } from './create-login-calls';
import { handleForward, resolveSocketTarget, resolveTcpTarget } from './handle-forward';
import { handleSession } from './handle-session';
import { createRemoteForwarding } from './remote-forwarding';
import type { RemoteForwardRequest } from './remote-forwarding';
import type { ConnectionContext, Login, SshDeps } from './types';

interface SshGatewayLimits {
  readonly authTimeoutMs: number;
  readonly maxUnauthenticated: number;
  readonly maxAuthFailures: number;

  // A client that vanished without a FIN would keep its imp awake for good.
  readonly keepaliveIntervalMs: number;
  readonly keepaliveCountMax: number;
}

// OpenSSH's MaxAuthTries is 6; the keepalive drops a silent client after
// about 45 s.
/* @internal */
export const DEFAULT_LIMITS: SshGatewayLimits = {
  authTimeoutMs: 30_000,
  maxUnauthenticated: 32,
  maxAuthFailures: 6,
  keepaliveIntervalMs: 15_000,
  keepaliveCountMax: 3,
};

export interface SshGatewayDeps extends Omit<SshDeps, 'loadHostKey'> {
  readonly hostKey: string;
  readonly limits?: Partial<SshGatewayLimits>;
}

export interface SshGateway {
  readonly port: number;
  readonly stop: () => Promise<void>;
}

interface PendingSocket {
  readonly socket: Socket;
  readonly cancelTimer: () => void;
}

type LoginOutcome = Login | 'query' | 'rejected';

export async function startSshGateway(
  deps: SshGatewayDeps,
  port: number,
  host: string,
): Promise<SshGateway> {
  const limits: SshGatewayLimits = { ...DEFAULT_LIMITS, ...deps.limits };

  const pending = new Map<string, PendingSocket>();
  const clients = new Set<Connection>();

  const ssh = new Server(
    {
      hostKeys: [deps.hostKey],
      ident: 'imp',
      keepaliveInterval: limits.keepaliveIntervalMs,
      keepaliveCountMax: limits.keepaliveCountMax,
    },
    (client, info) => {
      const key = buildRemoteKey(info.ip, info.port);
      const entry = pending.get(key);

      if (entry === undefined) {
        client.end();

        return;
      }

      clients.add(client);

      client.on('close', () => {
        clients.delete(client);
      });

      client.on('error', () => {
        client.end();
      });

      handleClient(
        {
          client,
          info,
          socket: entry.socket,
          maxAuthFailures: limits.maxAuthFailures,
          onAuthenticated: () => {
            entry.cancelTimer();
            pending.delete(key);
          },
        },
        deps,
      );
    },
  );

  const listener = createServer((socket) => {
    if (pending.size >= limits.maxUnauthenticated) {
      socket.destroy();

      return;
    }

    const key = buildRemoteKey(socket.remoteAddress ?? '', socket.remotePort ?? 0);

    const cancelTimer = deps.schedule(() => {
      socket.destroy();
    }, limits.authTimeoutMs);

    pending.set(key, { socket, cancelTimer });

    socket.once('close', () => {
      cancelTimer();

      pending.delete(key);
    });

    ssh.injectSocket(socket);
  });

  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);

    listener.listen(port, host, () => {
      listener.off('error', reject);

      resolve();
    });
  });

  const address = listener.address();

  return {
    port: typeof address === 'object' && address !== null ? address.port : port,
    stop: async () => {
      const closed = new Promise<void>((resolve) => {
        listener.close(() => {
          resolve();
        });
      });

      for (const client of clients) {
        client.end();
      }

      for (const entry of pending.values()) {
        entry.socket.destroy();
      }

      await closed;
    },
  };
}

function buildRemoteKey(ip: string, port: number): string {
  return `${ip} ${String(port)}`;
}

interface HandleClientOptions {
  readonly client: Connection;
  readonly info: ClientInfo;
  readonly socket: Socket;
  readonly maxAuthFailures: number;
  readonly onAuthenticated: () => void;
}

function handleClient(options: HandleClientOptions, deps: SshGatewayDeps): void {
  const client = options.client;
  const info = options.info;
  const login: { granted: Login | null; failures: number } = { granted: null, failures: 0 };

  const handleAuthentication = async (ctx: AuthContext): Promise<void> => {
    let outcome: LoginOutcome;

    try {
      outcome = await checkLogin(ctx, deps);
    } catch (error) {
      deps.log.warn('login check failed: {error}', {
        error: deps.channels.formatFailure(error),
      });

      ctx.reject(['publickey']);

      return;
    }

    match(outcome)
      .with('rejected', () => {
        ctx.reject(['publickey']);

        login.failures += 1;

        if (login.failures >= options.maxAuthFailures) {
          client.end();
        }
      })
      .with('query', () => {
        ctx.accept();
      })
      .with({ caller: P.any }, (granted) => {
        // ssh2 emits `ready` inside accept, so the login is set first.
        login.granted = granted;

        ctx.accept();
      })
      .exhaustive();
  };

  client.on('authentication', (ctx) => {
    deps.background.run('check an ssh login', () => handleAuthentication(ctx));
  });

  client.on('ready', () => {
    const granted = login.granted;

    if (granted === null) {
      client.end();

      return;
    }

    options.onAuthenticated();

    deps.log.info('login from {ip} as {caller}', {
      imp: granted.imp.name,
      ip: info.ip,
      caller: granted.caller.principal.display,
    });

    handleLogin(client, granted, buildSshEnv(info, options.socket), deps);
  });
}

// An unknown user, an unknown key and a key without `exec` on the imp get one
// answer, so nobody can probe for imp names.
async function checkLogin(ctx: AuthContext, deps: SshGatewayDeps): Promise<LoginOutcome> {
  if (ctx.method !== 'publickey') {
    return 'rejected';
  }

  const found = deps.access.readKeyCaller(ctx.key.data);

  if (found === null) {
    return 'rejected';
  }

  if (ctx.signature === undefined || ctx.blob === undefined) {
    return 'query';
  }

  if (!found.verify(ctx.blob, ctx.signature, ctx.hashAlgo)) {
    return 'rejected';
  }

  const caller = found.caller;

  // a username is an imp ID, a name or project/name, as an API call names an imp
  const ref = parseImpRef(ctx.username);

  if (ref === null) {
    return 'rejected';
  }

  // An ID names no project, so the grants that a project limits can only be checked on the imp the
  // ID reads.
  if (ref.kind === 'name' && !deps.access.couldReach(caller, ctx.username, ref)) {
    return 'rejected';
  }

  const imp = await deps.readImp(ref);

  if (
    imp === null ||
    imp.claim?.isHidden === true ||
    deps.access.decideImp(caller, imp, { scope: 'exec' }) !== null
  ) {
    return 'rejected';
  }

  return { caller, imp };
}

function handleLogin(
  client: Connection,
  granted: Login,
  sshEnv: readonly string[],
  deps: SshGatewayDeps,
): void {
  const ended = granted.caller.ended;

  const connection = new AbortController();

  const background = deps.background;

  const context: ConnectionContext = {
    calls: createLoginCalls(deps, granted, AbortSignal.any([ended, connection.signal])),
    channels: deps.channels,
    background,
    log: deps.log,
  };

  background.run('wake an imp for ssh', context.calls.wakeForLogin);

  const agent = createAgentForwarding(client, context);
  const remote = createRemoteForwarding(client, context);

  const stopClient = (): void => {
    client.end();
  };

  if (ended.aborted) {
    stopClient();
  } else {
    ended.addEventListener('abort', stopClient, { once: true });
  }

  client.on('close', () => {
    connection.abort();
    ended.removeEventListener('abort', stopClient);
    agent.stop();
    remote.stop();
  });

  client.on('session', (accept) => {
    handleSession(accept(), { ...context, sshEnv, agent });
  });

  client.on('tcpip', (accept, reject, request) => {
    background.run('forward an ssh tcp channel', () =>
      handleForward(accept, reject, resolveTcpTarget(request.destIP, request.destPort), context),
    );
  });

  client.on('openssh.streamlocal', (accept, reject, request) => {
    background.run('forward an ssh socket channel', () =>
      handleForward(
        accept,
        reject,
        resolveSocketTarget(request.socketPath, deps.channels.runDir),
        context,
      ),
    );
  });

  client.on('request', (accept, reject, name, info) => {
    const request = readForwardRequest(name, info);

    if (readIsCancel(name)) {
      remote.cancel(request, accept, reject);
    } else {
      background.run('open a remote ssh forward', () => remote.open(request, accept, reject));
    }
  });
}

// ssh2 types a global request's info for TCP, but a unix socket request
// carries socketPath.
function readForwardRequest(name: string, info: object): RemoteForwardRequest {
  if (name.includes('streamlocal')) {
    const socketPath: unknown = Reflect.get(info, 'socketPath');

    return { kind: 'unix', socketPath: typeof socketPath === 'string' ? socketPath : '' };
  }

  const bindAddr: unknown = Reflect.get(info, 'bindAddr');
  const bindPort: unknown = Reflect.get(info, 'bindPort');

  return {
    kind: 'tcp',
    bindAddr: typeof bindAddr === 'string' ? bindAddr : '',
    bindPort: typeof bindPort === 'number' ? bindPort : -1,
  };
}

function readIsCancel(name: string): boolean {
  return name.startsWith('cancel-');
}

// The variables as sshd sets them: the client's address and port, then the
// server's.
function buildSshEnv(info: ClientInfo, socket: Socket): readonly string[] {
  const client = `${info.ip} ${String(info.port)}`;
  const localPort = String(socket.localPort ?? 0);

  return [
    `SSH_CONNECTION=${client} ${socket.localAddress ?? ''} ${localPort}`,
    `SSH_CLIENT=${client} ${localPort}`,
  ];
}
