import type { Fit } from '@impz/api';
import type { HostProbe } from '../hosts/create-placed';

interface HostProbeOverrides {
  readonly fit?: Partial<Fit>;
  readonly mayExpose?: boolean;
}

export function buildMockHostProbe(overrides: Readonly<HostProbeOverrides> = {}): HostProbe {
  return {
    fit: {
      fits: true,
      reasons: [],
      sleepsOthers: false,
      freeMemoryMib: 8192,
      freeDiskBytes: 64 * 1024 ** 3,
      ...overrides.fit,
    },
    mayExpose: overrides.mayExpose ?? true,
  };
}
