import { ImpdError } from './impd-error';

// What anyone but its owner hears about a claimed imp, in the owner's words
export class ImpClaimedError extends ImpdError {
  override name = 'ImpClaimedError';
}
