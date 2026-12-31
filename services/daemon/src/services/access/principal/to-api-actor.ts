import { ApiActorSchema } from '@impz/api';
import type { ApiActor } from '@impz/api';
import { isOneOf } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { Principal } from '../../../platform/caller/types';

// The actor an audit row stores. A way in makes no `host` or `imp` principal, so a call by one
// has no actor to record.
export function toApiActor(kind: Principal['kind']): ApiActor {
  invariant(isOneOf(kind, ApiActorSchema.options), `a ${kind} principal has no audit actor`);

  return kind;
}
