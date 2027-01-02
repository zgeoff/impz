import type { StoredImp } from '../write-imp/stored-imp';
import { toStoredImp } from '../write-imp/to-stored-imp';
import type { LoggedImpEvent } from './imp-log-entry';

interface EventImps {
  readonly imp: StoredImp | null;

  // the imp before the change
  readonly was: StoredImp | null;
}

// The imps that an event logged, each null when it logged none
export function toEventImps(event: LoggedImpEvent): EventImps {
  const was = event.ev === 'ImpChanged' ? event.was : undefined;

  return {
    imp: event.imp === undefined ? null : toStoredImp(event.imp),
    was: was === undefined ? null : toStoredImp(was),
  };
}
