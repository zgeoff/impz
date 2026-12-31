import { toTagged } from '@zgeoff/std';
import type { ImpID } from '../../core/tables/types';
import type { Imp } from '../../core/write-imp/imp';
import { buildMockDefinition } from './build-mock-definition';

type Overrides = Partial<Omit<Imp, 'id'>> & { readonly id?: string };

// an awake imp, as the core hands it to a feature or a service
export function buildMockCoreImp(overrides: Overrides = {}): Imp {
  const { id, ...rest } = overrides;

  return {
    ...buildMockDefinition(),
    id: toTagged<ImpID>(id ?? 'imp-quarry'),
    state: 'running',
    error: null,
    vmID: 'v_quarry',
    slot: 3,
    claim: null,
    lastActiveAtMs: 1_742_779_638_019,
    lastRequestAtMs: null,
    awakeUntilMs: null,
    createdAtMs: 1_742_779_638_019,
    madeWith: null,
    diskChangedAtMs: null,
    hasHostFaultHold: false,
    hostFaultBootID: null,
    sleptAtMs: null,
    wakes: 0,
    awakeMs: 0,
    isBusy: false,
    uses: {},
    ...rest,
  };
}
