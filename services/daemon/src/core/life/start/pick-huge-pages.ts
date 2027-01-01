import type { VmConfig } from '../../../vm/vm-config';
import type { HugePages } from '../../drivers/vm/types';
import type { HostMemoryConfig } from '../../host-memory/types';

interface PageShape {
  readonly memoryMib: number;
  readonly maxMemoryMib: number;
}

interface PageSettings {
  // the host has the 2 MiB pool and the page handler
  readonly isOn: boolean;

  // an elastic imp may ask for transparent huge pages
  readonly isElasticTransparent: boolean;

  // an elastic imp takes the 2 MiB pool, where the pool is on
  readonly isElasticPool: boolean;
}

// Firecracker refuses a huge-page guest whose memory is not a whole number of huge pages, and an
// elastic imp grows in whole 2 MiB blocks. Firecracker gives the hot-plug region the guest's page
// size, so an elastic imp's plugged memory comes from the pool too.
export function pickHugePages(
  settings: Readonly<PageSettings>,
  imp: Readonly<PageShape>,
): HugePages {
  if (imp.memoryMib % 2 !== 0) {
    return 'None';
  }

  if (imp.maxMemoryMib > imp.memoryMib) {
    if (imp.maxMemoryMib % 2 !== 0) {
      return 'None';
    }

    if (settings.isOn && settings.isElasticPool) {
      return '2M';
    }

    return settings.isElasticTransparent ? 'Transparent' : 'None';
  }

  return settings.isOn ? '2M' : 'None';
}

// The pages that a cold start asks for, and those of an elastic imp that the pool has no room for.
export function pickColdPages(settings: Readonly<PageSettings>, imp: Readonly<PageShape>) {
  return {
    hugePages: pickHugePages(settings, imp),
    pickOffPool: () => pickHugePages({ ...settings, isElasticPool: false }, imp),
  };
}

// A kernel without transparent huge pages refuses Firecracker's madvise, which fails the boot,
// so the host's own kernel decides whether the setting takes effect.
export function readPageSettings(
  context: Readonly<{
    config: Pick<VmConfig, 'hugePages'> &
      Pick<HostMemoryConfig, 'isElasticTransparentHugePages' | 'isElasticPoolPages'>;
    probeTransparentHugePages: () => boolean;
  }>,
): PageSettings {
  return {
    isOn: context.config.hugePages !== null,
    isElasticPool: context.config.isElasticPoolPages,
    isElasticTransparent:
      context.config.isElasticTransparentHugePages && context.probeTransparentHugePages(),
  };
}
