import type { GuestLink } from '../drivers/network/slot-lease';
import type { HeldRecord } from '../turns/types';
import { createHeldCapture } from './create-held-capture';
import type { HeldCaptureDeps, HeldCaptureRequest, MemoryPlan } from './create-held-capture';

interface PausedMemoryPlan extends MemoryPlan {
  // the link that the guest has in its memory, which each imp that wakes with it needs
  readonly link: GuestLink;
}

interface PausedCaptureDeps extends HeldCaptureDeps {
  // refuses memory that no other imp could wake with, and leaves the guest alone
  readonly readPlan: (imp: HeldRecord, trigger: string) => Promise<PausedMemoryPlan>;
}

interface PausedCapture {
  readonly memoryID: string;
  readonly link: GuestLink;
}

// Captures the disk of a running imp and the memory that goes with it, for another imp.
export function createPausedCapture(deps: Readonly<PausedCaptureDeps>) {
  const capture = createHeldCapture(deps);

  return async (imp: HeldRecord, request: Readonly<HeldCaptureRequest>): Promise<PausedCapture> => {
    const plan = await deps.readPlan(imp, request.trigger);
    const memoryID = await capture(imp, request, plan);

    return { memoryID, link: plan.link };
  };
}
