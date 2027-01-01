import { getErrorMessage } from '@impz/shared';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { SlotLease } from '../../drivers/network/slot-lease';
import type { HeldRecord } from '../../turns/types';
import type { TemplateFiles } from '../templates/boot-templates';
import type { ColdBootLeasePurpose } from './types';

interface BootLeaseDeps {
  readonly releaseTemplate: (template: TemplateFiles) => Promise<void>;
}

interface BootLease {
  // the template that the boot restores, or null when it boots the kernel
  readonly template: TemplateFiles | null;
  readonly lease: SlotLease;
}

// A template that the imp holds needs a `claiming` lease. When that lease cannot be set up, the
// imp lets the template go and the kernel boots on a lease of its own.
export async function setUpBootLease(
  deps: Readonly<BootLeaseDeps>,
  imp: Pick<HeldRecord, 'name'>,
  template: TemplateFiles | null,
  setUpLease: (purpose: ColdBootLeasePurpose) => Promise<SlotLease>,
): Promise<BootLease> {
  if (template === null) {
    return { template, lease: await setUpLease('kernel') };
  }

  try {
    return { template, lease: await setUpLease('template') };
  } catch (error) {
    await deps.releaseTemplate(template);

    getImpdLogger('imps')
      .with({ imp: imp.name })
      .warning('the lease for boot template {key} failed, booting the kernel: {error}', {
        key: template.key.slice(0, 12),
        error: getErrorMessage(error),
      });

    return { template: null, lease: await setUpLease('kernel') };
  }
}
