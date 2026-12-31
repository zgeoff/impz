import { formatHostLabel, formatServiceLabel } from '@impz/api';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readImpByLabel } from '../../platform/db/read-imp-by-label';
import { readServiceByLabel } from '../../platform/db/read-service-by-label';
import type { ProxyImpRoute, ResolvedRoute } from '../../platform/http/proxy/types';

export async function readRoutedImp(
  db: ImpDatabase,
  route: ProxyImpRoute,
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

  const labelled = await readImpByLabel(db, route.label);

  const addressed = labelled === undefined ? await readServiceByLabel(db, route.label) : undefined;
  const imp = labelled ?? addressed?.imp;

  if (imp === undefined || (route.ownerId !== undefined && imp.id !== route.ownerId)) {
    return undefined;
  }

  const service = addressed === undefined ? null : { name: addressed.name, port: addressed.port };

  return {
    imp,
    service,
    isStill: (running) => {
      const label =
        service === null ? formatHostLabel(running) : formatServiceLabel(running, service.name);

      return label === route.label;
    },
  };
}
