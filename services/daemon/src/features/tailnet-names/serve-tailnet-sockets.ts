import { mkdir, readdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { formatHostLabel, formatImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { ImpRecord } from '../../platform/db/list-imps';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import type {
  ProxyListenOptions,
  ResolvedRoute,
  RoutedAddress,
} from '../../platform/http/proxy/types';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildTailnetSocketPath, buildTailnetSocketsDir } from './build-tailnet-socket-path';
import { collectTailnetServices, formatTailnetService } from './collect-tailnet-services';

export interface TailnetSocketSettings {
  readonly dataDir: string;
  readonly prefix: string;
}

interface SocketServer {
  readonly stop: (closeActive: boolean) => Promise<void>;
}

export interface ServeTailnetSocketsDeps {
  readonly db: ImpDatabase;

  // null when the host has no tailnet names: no socket is served
  readonly settings: TailnetSocketSettings | null;

  readonly startSocket: (path: string, route: ProxyListenOptions['route']) => SocketServer;
}

export interface TailnetSockets {
  readonly syncSockets: (imps: readonly ImpRecord[]) => Promise<void>;
  readonly readSocketPath: (impId: string) => string | null;

  // closes the imp's socket and its open connections; the next sync serves a new one when the imp
  // still has a service
  readonly closeSocket: (impId: string) => Promise<void>;
  readonly stopSockets: () => Promise<void>;
}

// Serves one socket for each imp that has a tailnet service, and none for any other imp.
export function serveTailnetSockets(deps: ServeTailnetSocketsDeps): TailnetSockets {
  const settings = deps.settings;

  if (settings === null) {
    return {
      syncSockets: () => Promise.resolve(),
      readSocketPath: () => null,
      closeSocket: () => Promise.resolve(),
      stopSockets: () => Promise.resolve(),
    };
  }

  const sockets = new Map<string, { readonly path: string; readonly server: SocketServer }>();
  const failed = new Set<string>();

  const directory = buildTailnetSocketsDir(settings.dataDir);

  const removeSocket = async (id: string): Promise<void> => {
    const socket = sockets.get(id);

    if (socket === undefined) {
      return;
    }

    sockets.delete(id);

    try {
      await socket.server.stop(true);

      await rm(socket.path, { force: true });
    } catch (error) {
      warnSocketFailure(`cannot stop the socket ${socket.path}`, error);
    }
  };

  const startSocket = async (id: string, path: string, label: string): Promise<void> => {
    try {
      // a socket file that a killed impd left would fail the bind
      await rm(path, { force: true });

      // the imp comes from its ID, and only while its socket path is this one
      const server = deps.startSocket(path, () => ({
        kind: 'imp',
        label,
        forwardsHost: true,
        resolveRoute: () => readSocketRoute(deps.db, settings, id, path),
      }));

      sockets.set(id, { path, server });
      failed.delete(id);
    } catch (error) {
      if (!failed.has(id)) {
        failed.add(id);

        getImpdLogger('proxy').warning('cannot listen on {path} for {name}: {error}', {
          path,
          name: label,
          error: String(error),
        });
      }
    }
  };

  return {
    syncSockets: async (imps) => {
      const wanted = new Map<string, { readonly path: string; readonly label: string }>();

      for (const [service, imp] of collectTailnetServices(imps, settings.prefix).wanted) {
        wanted.set(imp.id, {
          path: buildTailnetSocketPath(settings.dataDir, imp.id, service),
          label: formatImpRef(imp),
        });
      }

      for (const [id, socket] of sockets) {
        if (wanted.get(id)?.path !== socket.path) {
          await removeSocket(id);
        }
      }

      for (const id of failed) {
        if (!wanted.has(id)) {
          failed.delete(id);
        }
      }

      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });

        // a file that no imp's service uses is what a killed impd or a removed imp left
        const kept = new Set([...wanted.values()].map((entry) => basename(entry.path)));

        for (const file of await readdir(directory)) {
          if (!kept.has(file)) {
            await rm(join(directory, file), { recursive: true, force: true });
          }
        }
      } catch (error) {
        warnSocketFailure(`cannot prepare the sockets folder ${directory}`, error);
      }

      for (const [id, entry] of wanted) {
        if (!sockets.has(id)) {
          await startSocket(id, entry.path, entry.label);
        }
      }
    },
    readSocketPath: (impId) => sockets.get(impId)?.path ?? null,
    closeSocket: removeSocket,
    stopSockets: async () => {
      await Promise.all([...sockets.keys()].map((id) => removeSocket(id)));
    },
  };
}

// an optional feature never fails the sync, or the start of impd that runs it
function warnSocketFailure(what: string, error: unknown): void {
  getImpdLogger('proxy').warning('{what}: {error}', { what, error: getErrorMessage(error) });
}

async function readSocketRoute(
  db: ImpDatabase,
  settings: TailnetSocketSettings,
  id: string,
  path: string,
): Promise<ResolvedRoute | undefined> {
  const imp = await readImpById(db, id);

  return imp !== undefined && isSocketImp(settings, imp, path)
    ? { imp, service: null, isStill: (running) => isSocketImp(settings, running, path) }
    : undefined;
}

function isSocketImp(settings: TailnetSocketSettings, imp: RoutedAddress, path: string): boolean {
  const service = formatTailnetService(settings.prefix, formatHostLabel(imp));

  return (
    imp.claim === undefined && buildTailnetSocketPath(settings.dataDir, imp.id, service) === path
  );
}
