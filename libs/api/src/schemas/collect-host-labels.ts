import { formatHostLabel } from './format-host-label';
import { formatServiceLabel } from './format-service-label';

interface HostLabel {
  readonly label: string;

  // null: the imp's own HTTP port
  readonly service: string | null;
}

// Every DNS label that an imp is served at: its own, then one for each service that has a port, by
// the name of the service.
export function collectHostLabels(
  imp: Readonly<{
    project: string | null;
    name: string;
    servicePorts: Readonly<Record<string, number>>;
  }>,
): HostLabel[] {
  const services = Object.keys(imp.servicePorts).toSorted((left, right) =>
    left.localeCompare(right),
  );

  return [
    { label: formatHostLabel(imp), service: null },
    ...services.map((service) => ({ label: formatServiceLabel(imp, service), service })),
  ];
}
