import type { Subnet } from './net/derive-slot-address';
import type { Ipv6Setting } from './net/ipv6-plan';

export interface HostNetConfig {
  readonly portBase: number;
  readonly hostAddresses: readonly string[];
  readonly dns: readonly string[];
  readonly subnet: Subnet;
  readonly ipv6: Ipv6Setting;

  // each guest runs in a network namespace of its own; the instance names the namespaces
  readonly guestNetns: { readonly instance: string } | null;
}
