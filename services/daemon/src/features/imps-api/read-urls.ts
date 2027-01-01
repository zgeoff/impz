import { formatHostLabel, formatServiceLabel } from '@impz/api';
import type { SeenImp, URLDeps, Urls } from './types';

// Every address of an imp, and of each service that has a port.
export async function readUrls(deps: URLDeps, imp: SeenImp): Promise<Urls> {
  const label = formatHostLabel(imp);

  const services = Object.entries(imp.servicePorts)
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([name, port]) => {
      const serviceLabel = formatServiceLabel(imp, name);

      return {
        name,
        port,
        local: deps.formatLocalURL(serviceLabel),
        https: deps.formatHTTPSURL(serviceLabel),
      };
    });

  const serviceURL = deps.readServiceURL(imp);

  const publicURL = await deps.readPublicURL(imp);

  const tailnet =
    deps.readTailnetHost === null
      ? null
      : `http://${await deps.readTailnetHost()}:${String(deps.findPort(imp.slot))}`;

  return {
    local: deps.formatLocalURL(label),
    https: deps.formatHTTPSURL(label),
    public: publicURL,
    service: serviceURL,
    tailnet,
    services,
  };
}
