import type { Operation as ApiOperation } from '@impz/api';
import type { Operation } from '@impz/durable';
import { toApiOperation } from './to-api-operation';

interface CreateAnswerParts {
  readonly operation: Operation;

  // the create as its caller sees it, which is the operation itself unless its clean-up is stuck
  readonly visible: Operation;
  readonly parked: { readonly why: string } | null;
}

// A create in the API's words, which call every create `imp.create`
export function toCreateAnswer(parts: CreateAnswerParts): ApiOperation {
  // a create that has ended for its caller waits for nobody
  const waiting = parts.visible === parts.operation ? parts.parked : null;

  return { ...toApiOperation(parts.visible, waiting, 'create'), kind: 'imp.create' };
}
