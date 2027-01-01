import type { SystemInfo } from '@impz/api';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { BootStatus } from './types';

export async function countBootStatuses<T extends Pick<ImpRecord, 'state'>>(
  imps: readonly T[],
  read: (imp: T) => Promise<BootStatus>,
): Promise<SystemInfo['bootStatus']> {
  const outdated = { firecracker: 0, kernel: 0, agent: 0 };
  let noIpv6 = 0;
  let coldBoots = 0;
  const active = imps.filter((imp) => imp.state === 'running' || imp.state === 'sleeping');

  const results = await Promise.all(active.map(async (imp) => ({ imp, status: await read(imp) })));

  for (const result of results) {
    const imp = result.imp;
    const status = result.status;
    const parts = status.outdated ?? [];

    // A running imp's next sleep records what it runs, and the host cannot load
    // a snapshot from an older Firecracker or with no identity.
    const bootsCold =
      imp.state === 'sleeping'
        ? status.nextBootReason !== undefined
        : parts.includes('firecracker') || parts.includes('impd');

    if (bootsCold) {
      coldBoots += 1;
    }

    for (const part of parts) {
      if (part === 'ipv6') {
        noIpv6 += 1;
      } else if (part !== 'impd') {
        outdated[part] += 1;
      }
    }
  }

  return { coldBoots, outdated: noIpv6 === 0 ? outdated : { ...outdated, ipv6: noIpv6 } };
}
