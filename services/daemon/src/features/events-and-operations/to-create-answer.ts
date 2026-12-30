import type { Operation as ApiOperation } from '@impz/api';
import type { Operation } from '@impz/durable';
import { toVisibleCreate } from '../../core/create/to-visible-create';
import { parseOperationPrincipal } from '../../platform/caller/parse-operation-principal';
import { toApiOperation } from './to-api-operation';

// A create in the API's words, which call every create `imp.create`
export function toCreateAnswer(
  operation: Operation,
  parked: { readonly why: string } | null,
): ApiOperation {
  // impd's own create has no caller to end for, and shows for its stuck clean-up
  const visible =
    parseOperationPrincipal(operation.principal) === null ? operation : toVisibleCreate(operation);

  // a create that has ended for its caller waits for nobody
  const waiting = visible === operation ? parked : null;

  return { ...toApiOperation(visible, waiting, 'create'), kind: 'imp.create' };
}
