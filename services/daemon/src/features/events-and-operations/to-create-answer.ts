import type { Operation as ApiOperation } from '@impz/api';
import type { Operation } from '@impz/durable';
import { toVisibleCreate } from '../../core/create/to-visible-create';
import { toApiOperation } from './to-api-operation';

// A create in the API's words, which call every create `imp.create`
export function toCreateAnswer(
  operation: Operation,
  parked: { readonly why: string } | null,
): ApiOperation {
  const visible = toVisibleCreate(operation);

  // a create that has ended for its caller waits for nobody
  const waiting = visible === operation ? parked : null;

  return { ...toApiOperation(visible, waiting, 'create'), kind: 'imp.create' };
}
