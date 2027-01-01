import type { ImpAction, ImpState } from '@impz/api';
import type { ImpNeed } from '../../api/types';

type Need = Exclude<ImpNeed, 'read'>;

interface ActionRule {
  readonly action: ImpAction;
  readonly needs: Need;

  // the states in which the action changes something
  readonly states: readonly ImpState[];
}

const RULES: readonly ActionRule[] = [
  { action: 'use', needs: 'exec', states: ['running', 'sleeping', 'stopped', 'error'] },
  { action: 'start', needs: 'exec', states: ['sleeping', 'stopped', 'error'] },
  { action: 'sleep', needs: 'exec', states: ['running'] },
  { action: 'stop', needs: 'exec', states: ['running', 'sleeping', 'error'] },
  { action: 'update', needs: 'manage', states: ['running', 'sleeping', 'stopped', 'error'] },
  { action: 'copy', needs: 'copy', states: ['running', 'sleeping', 'stopped', 'error'] },
  {
    action: 'remove',
    needs: 'manage',
    states: ['creating', 'running', 'sleeping', 'stopped', 'error'],
  },
];

interface ActionFacts {
  readonly state: ImpState;
  readonly isClaimed: boolean;

  // whether work on the imp failed halfway and waits for somebody
  readonly isParked: boolean;
}

// What a caller may ask of an imp now. A lease or a VM that won't die can still refuse it.
export function pickAllowedActions(
  imp: ActionFacts,
  isAllowed: (need: Need) => boolean,
): ImpAction[] {
  if (imp.isClaimed) {
    return [];
  }

  return RULES.filter(
    (rule) =>
      rule.states.includes(imp.state) &&
      (!imp.isParked || rule.action === 'remove') &&
      isAllowed(rule.needs),
  ).map((rule) => rule.action);
}
