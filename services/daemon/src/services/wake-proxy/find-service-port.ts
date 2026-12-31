import type { Imp } from '../../core/write-imp/imp';

export function findServicePort(
  imp: Pick<Imp, 'servicePorts'>,
  service: string,
): number | undefined {
  return Object.hasOwn(imp.servicePorts, service) ? imp.servicePorts[service] : undefined;
}
