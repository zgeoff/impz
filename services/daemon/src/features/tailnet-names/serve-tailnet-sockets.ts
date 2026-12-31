import { mkdir, readdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { formatHostLabel, formatImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { FoundLabel, ProxyIngress, ProxyListener } from '../../platform/http/proxy/types';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { createSemaphore } from '../../platform/process/semaphore';
import { buildTailnetSocketPath, buildTailnetSocketsDir } from './build-tailnet-socket-path';
import { collectTailnetServices, formatTailnetService } from './collect-tailnet-services';

interface TailnetSocketSettings {
  readonly dataDir: string;
  readonly prefix: string;
}

interface ServeTailnetSocketsDeps {
  readonly settings: TailnetSocketSettings;
  readonly listen: ProxyIngress['listen'];
}

export interface TailnetSockets {
  readonly syncSockets: (imps: readonly ImpRecord[]) => Promise<void>;
  readonly readSocketPath: (impId: string) => string | null;

  // closes the imp's socket and its open connections; the next sync serves a new one when the imp
  // still has a service
  readonly closeSocket: (impId: string) => Promise<void>;

  // a sync that comes after it serves nothing
  readonly stopSockets: () => Promise<void>;
}

// Serves one socket for each imp that has a tailnet service, and none for any other imp.
export function serveTailnetSockets(deps: ServeTailnetSocketsDeps): TailnetSockets {
  const settings = deps.settings;

  const sockets = new Map<string, { readonly path: string; readonly listener: ProxyListener }>();
  const failed = new Set<string>();

  const directory = buildTailnetSocketsDir(settings.dataDir);
  const turns = createSemaphore(1);
  const state = { stopped: false };

  const removeSocket = async (id: string): Promise<void> => {
    const socket = sockets.get(id);

    if (socket === undefined) {
      return;
    }

    sockets.delete(id);

    try {
      await socket.listener.close('now');

      await rm(socket.path, { force: true });
    } catch (error) {
      warnSocketFailure(`cannot stop the socket ${socket.path}`, error);
    }
  };

  const startSocket = async (id: string, path: string, label: string): Promise<void> => {
    try {
      // a socket file that a killed impd left would fail the bind
      await rm(path, { force: true });

      const listener = deps.listen({
        unix: path,
        route: () => ({
          kind: 'imp',
          label,
          id,
          service: null,
          isStill: (imp) => isSocketImp(settings, imp, path),
          visitor: 'tailnet',
          dropsAuthorization: false,
          keepsForwardedHost: true,
        }),
      });

      sockets.set(id, { path, listener });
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

  const runSync = async (imps: readonly ImpRecord[]): Promise<void> => {
    if (state.stopped) {
      return;
    }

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
  };

  return {
    syncSockets: (imps) => turns.run(() => runSync(imps)),
    readSocketPath: (impId) => sockets.get(impId)?.path ?? null,
    closeSocket: (impId) => turns.run(() => removeSocket(impId)),
    stopSockets: () => {
      state.stopped = true;

      return turns.run(async () => {
        await Promise.all([...sockets.keys()].map((id) => removeSocket(id)));
      });
    },
  };
}

// an optional feature never fails the sync, or the start of impd that runs it
function warnSocketFailure(what: string, error: unknown): void {
  getImpdLogger('proxy').warning('{what}: {error}', { what, error: getErrorMessage(error) });
}

function isSocketImp(
  settings: TailnetSocketSettings,
  imp: Parameters<FoundLabel['isStill']>[0],
  path: string,
): boolean {
  const service = formatTailnetService(settings.prefix, formatHostLabel(imp));
  const isClaimed = (imp.claim ?? null) !== null;

  return !isClaimed && buildTailnetSocketPath(settings.dataDir, imp.id, service) === path;
}
