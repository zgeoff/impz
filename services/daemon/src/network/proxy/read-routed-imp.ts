import { formatHostLabel, formatServiceLabel } from '@impz/api';
import type { ImpRecord } from '../../platform/db/list-imps';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readImpByLabel } from '../../platform/db/read-imp-by-label';
import { readServiceByLabel } from '../../platform/db/read-service-by-label';
import { buildTailnetSocketPath } from '../tailnet-names/build-tailnet-socket-path';
import { formatTailnetService } from '../tailnet-names/collect-tailnet-services';
import type { TailnetSocketSettings } from './serve-tailnet-sockets';
import type { ProxyRoute } from './wake-proxy';

interface RoutedImpDeps {
  readonly db: ImpDatabase;
  readonly tailnetSockets?: TailnetSocketSettings | null;
}

type ImpRoute = Extract<ProxyRoute, { kind: 'imp' }>;

type RoutedIdentity = Pick<ImpRecord, 'id' | 'name' | 'project'>;

type RoutedAddress = RoutedIdentity & { readonly moveState: string | null };

export interface ResolvedRoute {
  readonly imp: RoutedIdentity;
  readonly service: Readonly<{ name: string; port: number }> | null;
  readonly isStill: (imp: RoutedAddress) => boolean;
}

export async function readRoutedImp(
  deps: RoutedImpDeps,
  route: ImpRoute,
): Promise<ResolvedRoute | undefined> {
  const authorized = route.authorized;

  if (authorized !== undefined) {
    return route.ownerId !== undefined && authorized.id !== route.ownerId
      ? undefined
      : {
          imp: authorized,
          service: null,
          isStill: (imp) => imp.name === authorized.name && imp.project === authorized.project,
        };
  }

  const socket = route.socket;
  const settings = deps.tailnetSockets ?? null;

  const labelled =
    socket === undefined
      ? await readImpByLabel(deps.db, route.label)
      : await readSocketImp(deps.db, settings, socket);

  const addressed =
    labelled === undefined && socket === undefined
      ? await readServiceByLabel(deps.db, route.label)
      : undefined;

  const imp = labelled ?? addressed?.imp;

  if (imp === undefined || (route.ownerId !== undefined && imp.id !== route.ownerId)) {
    return;
  }

  const service = addressed === undefined ? null : { name: addressed.name, port: addressed.port };

  return {
    imp,
    service,
    isStill: (running) => {
      if (socket !== undefined) {
        return settings !== null && isSocketImp(settings, running, socket.path);
      }

      const label =
        service === null ? formatHostLabel(running) : formatServiceLabel(running, service.name);

      return label === route.label;
    },
  };
}

async function readSocketImp(
  db: ImpDatabase,
  settings: TailnetSocketSettings | null,
  socket: Readonly<{ impId: string; path: string }>,
): Promise<ImpRecord | undefined> {
  const imp = await readImpById(db, socket.impId);

  return imp !== undefined && settings !== null && isSocketImp(settings, imp, socket.path)
    ? imp
    : undefined;
}

function isSocketImp(settings: TailnetSocketSettings, imp: RoutedAddress, path: string): boolean {
  const service = formatTailnetService(settings.prefix, formatHostLabel(imp));

  return (
    imp.moveState === null && buildTailnetSocketPath(settings.dataDir, imp.id, service) === path
  );
}
