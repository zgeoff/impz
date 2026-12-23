import { formatHostLabel } from '@impz/api';
import type { ImpRecord } from '../../platform/db/list-imps';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readImpByLabel } from '../../platform/db/read-imp-by-label';
import { readServiceByLabel } from '../../platform/db/read-service-by-label';
import { buildTailnetSocketPath } from '../tailnet-names/build-tailnet-socket-path';
import { formatTailnetService } from '../tailnet-names/collect-tailnet-services';
import type { TailnetSocketSettings } from './serve-tailnet-sockets';

export interface RoutedImp {
  readonly imp: ImpRecord;

  // the service whose own address the request names; null for the imp's address
  readonly service: Readonly<{ name: string; port: number }> | null;
}

interface RoutedImpDeps {
  readonly db: ImpDatabase;
  readonly tailnetSockets?: TailnetSocketSettings | null;
}

interface LabelRoute {
  readonly label: string;
  readonly socket?: { readonly impId: string; readonly path: string };
}

// The imp a route names, and the service when the label is a service's. The public listener hands
// over an imp it authorized instead, so no request from the internet reaches a service here.
export async function readRoutedImp(
  deps: RoutedImpDeps,
  route: Readonly<LabelRoute>,
): Promise<RoutedImp | undefined> {
  if (route.socket !== undefined) {
    return readSocketImp(deps, route.socket);
  }

  const imp = await readImpByLabel(deps.db, route.label);

  if (imp !== undefined) {
    return { imp, service: null };
  }

  const found = await readServiceByLabel(deps.db, route.label);

  return found && { imp: found.imp, service: { name: found.name, port: found.port } };
}

async function readSocketImp(
  deps: RoutedImpDeps,
  socket: Readonly<{ impId: string; path: string }>,
): Promise<RoutedImp | undefined> {
  const imp = await readImpById(deps.db, socket.impId);

  const settings = deps.tailnetSockets ?? null;

  if (imp === undefined || settings === null || imp.moveState !== null) {
    return undefined;
  }

  const service = formatTailnetService(settings.prefix, formatHostLabel(imp));
  const current = buildTailnetSocketPath(settings.dataDir, imp.id, service);

  return current === socket.path ? { imp, service: null } : undefined;
}
