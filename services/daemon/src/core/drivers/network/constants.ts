// the tap of a guest inside its namespace
export const GUEST_TAP = 'tap0';

// where `ip netns add` puts the namespace's handle, which the jailer, ksm-exec and nsenter open
export function buildNetnsPath(netns: string): string {
  return `/var/run/netns/${netns}`;
}

export function buildNetnsName(instance: string, slot: number): string {
  return `imp-${instance}-${String(slot)}`;
}

// the namespace of the template build's guest, which holds no lease
export function buildTemplateNetnsName(instance: string): string {
  return `imp-${instance}-tpl`;
}
