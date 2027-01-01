import type { ImpLogEntry } from '../../platform/db/imp-log-entry';

// An update that moves an imp to another project gives it another host label, and so renames it
// on the private networks it belongs to and on its listener, tailnet service and public record.
export function isHostLabelChange(
  event: Readonly<ImpLogEntry>,
): event is Extract<ImpLogEntry, { readonly ev: 'ImpChanged' }> {
  return event.ev === 'ImpChanged' && event.fromHostLabel !== undefined;
}
