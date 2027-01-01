import { hostname } from 'node:os';

// the container's hostname is its dev instance's name, so two instances' namespaces read apart
export function readNetnsInstance(): string {
  return (
    hostname()
      .replaceAll(/[^a-zA-Z0-9]+/gv, '-')
      .replaceAll(/^-+|-+$/gv, '') || 'imp'
  );
}
