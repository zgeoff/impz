import { buildRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';

export function buildLimitRefusal(limit: 'bytes' | 'files', max: number): Refused {
  const over =
    limit === 'bytes'
      ? `over ${String(Math.floor(max / 1024 ** 2))} MiB (IMP_BUILD_IMAGE_MAX_MIB)`
      : `over ${String(max)} files (IMP_BUILD_IMAGE_MAX_FILES)`;

  return buildRefused('BAD_REQUEST', `the built image's filesystem is ${over}`);
}
