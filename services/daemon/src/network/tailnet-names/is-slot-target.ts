import { countSlots } from '../../host-net/net/derive-slot-address';
import type { SlotPlan } from '../../host-net/net/derive-slot-address';

const LOOPBACK_TARGET = /^http:\/\/127\.0\.0\.1:(?<port>\d+)$/v;

// A target on one of the slots' tailnet ports on loopback: what impd served a tailnet service to before it
// served sockets.
export function isSlotTarget(target: string, plan: Pick<SlotPlan, 'subnet' | 'portBase'>): boolean {
  const port = Number(LOOPBACK_TARGET.exec(target)?.groups?.['port']);

  return port >= plan.portBase && port < plan.portBase + countSlots(plan.subnet);
}
