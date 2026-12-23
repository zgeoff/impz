import type { DefinedFault, FailOptions, FaultHandle, RawFault } from '../types';

export type FaultAction =
  | { readonly kind: 'answer'; readonly answer: DefinedFault | RawFault }
  | { readonly kind: 'stall' };

interface FaultRule {
  // a procedure, or a path that starts with `/`
  readonly target: string;
  readonly action: FaultAction;
  readonly when: ((input: unknown) => boolean) | undefined;
  remaining: number | null;
}

export interface FaultRules {
  readonly add: (target: string, action: FaultAction, options?: FailOptions) => FaultHandle;
  readonly clear: () => void;

  // the action of the first rule that matches one of the request's targets, which uses up one of
  // its calls
  readonly take: (targets: readonly string[], input: unknown) => FaultAction | null;
}

export function createFaultRules(): FaultRules {
  let rules: FaultRule[] = [];

  const drop = (rule: FaultRule): void => {
    rules = rules.filter((candidate) => candidate !== rule);
  };

  return {
    add: (target, action, options = {}) => {
      const rule: FaultRule = {
        target,
        action,
        when: options.when,
        remaining: options.times ?? null,
      };

      rules.push(rule);

      return {
        clear: () => {
          drop(rule);
        },
      };
    },
    clear: () => {
      rules = [];
    },
    take: (targets, input) => {
      const rule = rules.find(
        (candidate) =>
          targets.includes(candidate.target) &&
          (candidate.when === undefined || candidate.when(input)),
      );

      if (rule === undefined) {
        return null;
      }

      if (rule.remaining !== null) {
        rule.remaining -= 1;

        if (rule.remaining <= 0) {
          drop(rule);
        }
      }

      return rule.action;
    },
  };
}
