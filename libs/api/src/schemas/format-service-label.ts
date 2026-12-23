import { formatHostLabel } from './format-host-label';

// The most characters that DNS lets one part of an address hold.
export const HOST_LABEL_MAX = 63;

// The one DNS label a service with a port of its own is served at: `<service>--<name>`, and
// `<service>--<name>--<project>` in a project. It can equal an imp's label, so impd refuses to
// write the second, and finds a service by this label's equality, never by splitting it.
export function formatServiceLabel(
  imp: Readonly<{ project: string | null; name: string }>,
  service: string,
): string {
  return `${service}--${formatHostLabel(imp)}`;
}
