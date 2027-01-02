import type { CpuSettings } from '../rows/list-imps';
import { buildRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';

// Below this limit the VMM thread starves and a boot times out.
const MIN_CPU_LIMIT = 0.1;
const DEFAULT_CPU_WEIGHT = 100;

interface CpuInput {
  readonly cpuLimit?: number | null | undefined;
  readonly cpuWeight?: number | undefined;
}

export function resolveCpuSettings(
  input: CpuInput,
  current: CpuSettings | null,
  hostCpus: number,
): CpuSettings | Refused {
  const limit = input.cpuLimit === undefined ? (current?.limit ?? null) : input.cpuLimit;
  const weight = input.cpuWeight ?? current?.weight ?? DEFAULT_CPU_WEIGHT;

  if (limit !== null && (limit < MIN_CPU_LIMIT || limit > hostCpus)) {
    return buildRefused(
      'BAD_REQUEST',
      `a CPU limit is from ${String(MIN_CPU_LIMIT)} to the host's ${String(hostCpus)} cores`,
    );
  }

  if (!Number.isInteger(weight) || weight < 1 || weight > 10_000) {
    return buildRefused('BAD_REQUEST', 'a CPU weight is a whole number from 1 to 10000');
  }

  return { limit, weight };
}
