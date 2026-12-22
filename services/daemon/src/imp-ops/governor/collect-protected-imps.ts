import type { ImpAttributes } from '@impz/api';
import type { ProtectedImp } from '../../vm/imps-contract/ram-budget-error';

interface Candidate {
  readonly id: string;
  readonly name: string;
  readonly attributes: ImpAttributes;
  readonly ramMib: number;
  readonly held: boolean;
  readonly busy: boolean;
}

// The imps that a refusal names as those it could not sleep, leaving out the one it made room for.
export function collectProtectedImps(
  candidates: readonly Candidate[],
  protectedId: string | null,
): ProtectedImp[] {
  return candidates
    .filter((candidate) => candidate.id !== protectedId)
    .filter((candidate) => candidate.held || candidate.busy)
    .map((candidate) => ({
      name: candidate.name,
      attributes: candidate.attributes,
      ramMib: candidate.ramMib,
      leased: candidate.held,
      busy: candidate.busy,
    }));
}
