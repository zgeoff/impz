import type { HeldRecord } from '../../core/turns/types';
import type { HugePages } from '../../vm/runtime';
import type { TemplateFiles } from '../../vm/templates/boot-templates';
import type { ImpHost, ImpVms } from './imp-context';

// The boot template that the imp's cold boot restores, held for it, or null for a boot of the
// kernel. The restored guest maps the template's memory until the imp's next sleep or stop commits.
// A gone template, or an elastic imp, which has no hot-plug region there, boots the kernel.
export async function holdColdTemplate(
  context: ImpHost & ImpVms,
  imp: HeldRecord,
  hugePages: HugePages,
): Promise<TemplateFiles | null> {
  const templates = context.templates;

  if (templates === null || imp.maxMemoryMib > imp.memoryMib) {
    return null;
  }

  const found = await templates.requestTemplate({
    vcpus: imp.vcpus,
    memoryMib: imp.memoryMib,
    hugePages,
  });

  if (found === null) {
    return null;
  }

  const isHeld = await templates.hold(found, imp.id);

  return isHeld ? found : null;
}
