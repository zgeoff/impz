// The tap of a guest inside its namespace, and the namespace's end of the veth
export const GUEST_TAP = 'tap0';
export const VETH_IF = 'veth0';
export const NAMESPACE_TABLE = 'inet imp_ns';

// The veth carries only link-local addresses: the host end and the namespace end.
export const GATEWAY_V4 = '169.254.0.1';
export const NAMESPACE_V4 = '169.254.0.2';
export const GATEWAY_V6 = 'fe80::a9fe:1';
export const NAMESPACE_V6 = 'fe80::a9fe:2';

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
