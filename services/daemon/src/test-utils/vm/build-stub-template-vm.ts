import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { VmTemplates } from '../../core/drivers/vm/types';
import type { DiskBudget } from '../../core/files/disk-budget';

export function buildStubTemplateVm(diskBudget: Pick<DiskBudget, 'readStatus'>) {
  const builds: Parameters<VmTemplates['build']>[0][] = [];
  const pendingAtBuild: number[] = [];

  const createVm: VmTemplates['build'] = async (plan) => {
    builds.push(plan);

    const status = await diskBudget.readStatus();

    pendingAtBuild.push(status.pendingBytes);

    await mkdir(plan.folder, { recursive: true });
    await writeFile(join(plan.folder, 'vmstate'), 'vmstate');
    await writeFile(join(plan.folder, 'mem'), 'mem');
  };

  return { buildVm: createVm, builds, pendingAtBuild };
}
