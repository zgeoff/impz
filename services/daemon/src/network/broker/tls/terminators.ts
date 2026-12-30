import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import type { Server } from 'bun';
import { NO_IDLE_TIMEOUT_S } from '../../../platform/http/no-idle-timeout-s';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { LeafCertificate } from './broker-ca';
import { RELAY_SOCKET_HANDLER } from './relay-socket-handler';
import type { RelayData } from './relay-socket-handler';

// One TLS server per lease and host, not one per lease with SNI: Bun serves an
// unknown SNI with the first certificate, and a reload does not swap
// certificates.

// a git push sends its whole pack in one request body
const MAX_REQUEST_BODY_BYTES = 8 * 1024 ** 3;

// One server per lease and host, so a slot's next lease shares none with the last.
export interface TerminatorKey {
  readonly leaseId: string;
  readonly impId: string;

  readonly impName: string;

  // the project the imp had when its server opened, for a request that comes after a destroy
  readonly impProject: string | null;
  readonly host: string;
}

export interface Terminators {
  readonly open: (key: TerminatorKey) => Promise<string>;

  readonly prune: (keep: (key: TerminatorKey) => boolean) => Promise<void>;
  readonly stop: () => Promise<void>;
}

export interface LiveConnections {
  readonly track: (close: () => void) => () => void;
}

export interface TerminatorDeps {
  readonly socketDir: string;
  readonly issueLeaf: (host: string) => Promise<LeafCertificate>;
  readonly isLeafDue: (leaf: LeafCertificate) => boolean;
  readonly createHandler: (
    key: TerminatorKey,
    connections: LiveConnections,
  ) => (request: Request, server: Server<RelayData>) => Promise<Response | undefined>;
}

interface Entry {
  readonly key: TerminatorKey;
  readonly socket: string;
  readonly leaf: LeafCertificate;

  readonly stop: (force: boolean) => Promise<void>;
}

interface Pair {
  readonly key: TerminatorKey;
  readonly closers: Set<() => void>;
}

export function createTerminators(deps: TerminatorDeps): Terminators {
  rmSync(deps.socketDir, { recursive: true, force: true });
  mkdirSync(deps.socketDir, { recursive: true, mode: 0o700 });

  const entries = new Map<string, Promise<Entry>>();

  // kept apart from the servers, so a connection on a server that a new leaf
  // replaced still closes with its pair
  const pairs = new Map<string, Pair>();

  const counter = { next: 0 };

  // short names: a unix socket path has a 108-byte limit
  const buildSocketPath = (): string => {
    counter.next += 1;

    return join(deps.socketDir, `${String(counter.next)}.sock`);
  };

  const makeConnections = (id: string, key: TerminatorKey): LiveConnections => ({
    track: (close) => {
      const pair = pairs.get(id) ?? { key, closers: new Set<() => void>() };

      pairs.set(id, pair);
      pair.closers.add(close);

      return () => {
        pair.closers.delete(close);

        if (pair.closers.size === 0 && pairs.get(id) === pair) {
          pairs.delete(id);
        }
      };
    },
  });

  // A server that a prune dropped or whose leaf a new one replaced stops taking connections at
  // once, but Bun's stop waits for each open one, and an open WebSocket can stay for hours, so a
  // prune does not wait for it.
  const retired = new Set<Entry>();

  const retire = async (entry: Entry): Promise<void> => {
    retired.add(entry);

    try {
      await entry.stop(false);
    } finally {
      retired.delete(entry);
    }
  };

  const retireLogged = async (entry: Entry): Promise<void> => {
    try {
      await retire(entry);
    } catch (error) {
      getImpdLogger('broker').warning('could not retire the listener for {host}: {error}', {
        host: entry.key.host,
        error: getErrorMessage(error),
      });
    }
  };

  const start = async (id: string, key: TerminatorKey): Promise<Entry> => {
    const leaf = await deps.issueLeaf(key.host);

    const socket = buildSocketPath();

    const server = Bun.serve<RelayData>({
      unix: socket,
      tls: { cert: leaf.certPem, key: leaf.keyPem },

      // a slow model call that answers in one piece can sit quiet for minutes; the guest's TCP
      // connection decides when it is over
      idleTimeout: NO_IDLE_TIMEOUT_S,
      maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
      fetch: deps.createHandler(key, makeConnections(id, key)),
      websocket: RELAY_SOCKET_HANDLER,
    });

    return {
      key,
      socket,
      leaf,
      stop: async (force) => {
        const drained = server.stop(force);

        try {
          rmSync(socket, { force: true });
        } finally {
          await drained;
        }
      },
    };
  };

  return {
    open: async (key) => {
      const id = `${key.leaseId}\n${key.host}`;
      const existing = entries.get(id);

      if (existing !== undefined) {
        const entry = await existing;

        return entry.socket;
      }

      const started = start(id, key);

      entries.set(id, started);

      try {
        const entry = await started;

        return entry.socket;
      } catch (error) {
        entries.delete(id);
        throw error;
      }
    },
    prune: async (keep) => {
      for (const [id, pair] of pairs) {
        if (!keep(pair.key)) {
          pairs.delete(id);

          for (const close of pair.closers) {
            close();
          }
        }
      }

      // A dropped pair's connections are closed above, so its stop ends once its requests do, and
      // the prune waits for that: a lease drain that runs after it must find the server gone.
      const stopping: Promise<void>[] = [];

      for (const [id, pending] of entries) {
        const entry = await readSettled(pending);

        if (entry === null || !keep(entry.key)) {
          entries.delete(id);

          if (entry !== null) {
            stopping.push(retire(entry));
          }
        } else if (deps.isLeafDue(entry.leaf)) {
          entries.delete(id);

          ignoreRejection(retireLogged(entry), 'retireLogged logs the failure');
        }
      }

      await Promise.all(stopping);
    },
    stop: async () => {
      const all = await Promise.all([...entries.values()].map((pending) => readSettled(pending)));

      entries.clear();
      pairs.clear();

      await Promise.all(
        [...all, ...retired].map(async (entry) => {
          await entry?.stop(true);
        }),
      );

      retired.clear();

      rmSync(deps.socketDir, { recursive: true, force: true });
    },
  };
}

async function readSettled(pending: Promise<Entry>): Promise<Entry | null> {
  try {
    return await pending;
  } catch {
    return null;
  }
}
