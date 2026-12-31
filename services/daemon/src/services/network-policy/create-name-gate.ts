import { EGRESS_MODE_TRAITS } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { isNameAllowed, listExactNames } from './build-allow-rules';
import type { AllowRules } from './build-allow-rules';
import type { QueryVerdict } from './create-query-handler';
import type { EgressEnforcement, EnforcementResult } from './egress-enforcement';
import type { AddressAnswer, EgressSets } from './egress-sets';
import { requireApplied } from './require-applied';
import type { SlotView } from './types';

export interface NameGateDeps {
  // the slot as the table in force has it
  readonly findSlot: (slot: number) => SlotView | undefined;
  readonly sets: Pick<EgressSets, 'isAlias' | 'record' | 'sweep'>;

  readonly enforcement: Pick<EgressEnforcement, 'allow' | 'withdraw'>;
  readonly isGranted: (impId: string, host: string) => Promise<boolean>;
  readonly resolveExact: (name: string) => Promise<readonly AddressAnswer[]>;
  readonly now: () => number;
}

export interface NameGate {
  readonly checkName: (slot: number, name: string) => Promise<QueryVerdict | null>;
  readonly writeAnswers: (
    slot: number,
    names: readonly string[],
    answers: readonly AddressAnswer[],
  ) => Promise<void>;

  // looks up the policy's names that hold no wildcard, before the guest asks; logs each failure
  readonly resolveExactNames: (slot: number) => Promise<void>;

  // While a new policy waits for its table, admits only the answers that both policies allow.
  // Returns the end of the restriction.
  readonly restrictAnswers: (slot: number, rules: AllowRules) => () => void;

  // takes each address whose answer has expired out of its slot's set
  readonly removeExpired: () => Promise<void>;
}

// Decides which names a guest may look up, and which of the answers its firewall lets it reach.
export function createNameGate(deps: NameGateDeps): NameGate {
  const restrictions = new Map<number, AllowRules>();

  const isAdmitted = (slot: number, rules: AllowRules, name = ''): boolean =>
    isNameAllowed(rules, name) || deps.sets.isAlias(slot, name, deps.now());

  const writeAnswers: NameGate['writeAnswers'] = async (slot, names, answers) => {
    const view = deps.findSlot(slot);
    const restriction = restrictions.get(slot);

    // The lookup took time, and the policy may have changed since, so the name is checked again.
    if (
      view === undefined ||
      !hasAllowList(view) ||
      !isAdmitted(slot, view.rules, names[0]) ||
      (restriction !== undefined && !isAdmitted(slot, restriction, names[0]))
    ) {
      return;
    }

    const change = deps.sets.record(slot, names, answers, deps.now());

    if (change.added.length > 0 || change.removed.length > 0) {
      const grant = { leaseID: view.leaseID, addresses: change.added };

      const result = await deps.enforcement.allow(grant, change.removed);

      requireApplied(result);
    }
  };

  return {
    checkName: async (slot, name) => {
      const view = deps.findSlot(slot);

      if (view === undefined) {
        return null;
      }

      const traits = EGRESS_MODE_TRAITS[view.entry.policy.mode];

      if (traits.isOpen) {
        return 'answer';
      }

      if (traits.isPublic) {
        return 'screen';
      }

      if (traits.hasAllowList && isAdmitted(slot, view.rules, name)) {
        return 'admit';
      }

      const granted = await deps.isGranted(view.entry.impId, name);

      return granted ? 'answer' : 'refuse';
    },

    writeAnswers,

    resolveExactNames: async (slot) => {
      const view = deps.findSlot(slot);

      if (view === undefined || !hasAllowList(view)) {
        return;
      }

      for (const name of listExactNames(view.entry.policy.allow)) {
        try {
          const answers = await deps.resolveExact(name);

          // The lookup took time, and the slot may have a new occupant by now, whose policy would
          // admit these answers.
          if (deps.findSlot(slot)?.leaseID !== view.leaseID) {
            return;
          }

          await writeAnswers(slot, [name], answers);
        } catch (error) {
          getImpdLogger('egress')
            .with({ imp: view.entry.name })
            .warning('resolving {name}: {error}', { name, error: getErrorMessage(error) });
        }
      }
    },

    restrictAnswers: (slot, rules) => {
      restrictions.set(slot, rules);

      return () => {
        restrictions.delete(slot);
      };
    },

    removeExpired: async () => {
      const due = deps.sets.sweep(deps.now());

      await requireAll(
        [...due].flatMap(([slot, addresses]) => {
          const view = deps.findSlot(slot);

          return view !== undefined && hasAllowList(view)
            ? [deps.enforcement.withdraw({ leaseID: view.leaseID, addresses })]
            : [];
        }),
      );
    },
  };
}

function hasAllowList(view: SlotView): boolean {
  return EGRESS_MODE_TRAITS[view.entry.policy.mode].hasAllowList;
}

async function requireAll(changes: readonly Promise<EnforcementResult>[]): Promise<void> {
  for (const result of await Promise.all(changes)) {
    requireApplied(result);
  }
}
