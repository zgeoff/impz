import { oc } from '@orpc/contract';
import { openapi } from '@orpc/openapi';
import {
  MoveCommitReplySchema,
  MoveOfferReplySchema,
  MoveOfferSchema,
} from '../schemas/move-offer-schema';

// The routes are plain JSON POSTs, the wire of an impd that predates the contract, so a source and
// a target on either side of that change still move imps between them.
export const movePeerContract = {
  offer: oc
    .meta(openapi({ method: 'POST', path: '/move/offer' }))
    .input(MoveOfferSchema)
    .output(MoveOfferReplySchema),

  commit: oc.meta(openapi({ method: 'POST', path: '/move/commit' })).output(MoveCommitReplySchema),

  abort: oc.meta(openapi({ method: 'POST', path: '/move/abort' })).output(MoveCommitReplySchema),
};
