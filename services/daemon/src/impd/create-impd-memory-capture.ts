import { createMemoryCapture } from '../core/capture/create-memory-capture';
import type { MemoryCapture } from '../core/capture/create-memory-capture';
import { createSleepVMs } from '../core/life/vms/create-sleep-vms';
import type { WakeDependencies } from '../core/life/vms/types';
import type { ImpdDeps } from './impd-deps';

interface MemoryCaptureParts extends Pick<Parameters<typeof createSleepVMs>[0], 'findRuntime'> {
  // the imp service, which is built after the capture
  readonly findService: () => { readonly wakeDependencies: WakeDependencies };
}

export function createImpdMemoryCapture(
  deps: Pick<ImpdDeps, 'clock' | 'storage'>,
  parts: Readonly<MemoryCaptureParts>,
): MemoryCapture {
  const findCalls = () => parts.findService().wakeDependencies;

  return createMemoryCapture({
    findVMs: createSleepVMs({ findRuntime: parts.findRuntime, findCalls }),
    findCalls,
    storage: deps.storage,
    now: deps.clock.now,
  });
}
