import { procedureOwners } from '@impz/api';
import { RefusedError } from '../cli/refused-error';

export function requireCommands(): void {
  if (!Object.hasOwn(procedureOwners, 'exec.ticket')) {
    throw new RefusedError('MISSING_FEATURE', 'This impz build does not support Commands.');
  }
}
