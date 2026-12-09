import { oc } from '@orpc/contract';
import { openapi } from '@orpc/openapi';
import {
  MoveCommitReplySchema,
  MoveOfferReplySchema,
  MoveOfferSchema,
} from '../schemas/move-offer-schema';
import { NoInputSchema } from '../schemas/no-input-schema';

// The routes are plain JSON POSTs, the wire of an impd that predates the contract, so a source and
// a target on either side of that change still move imps between them.
export const movePeerContract = {
  offer: oc
    .meta(openapi({ method: 'POST', path: '/move/offer' }))
    .input(MoveOfferSchema)
    .output(MoveOfferReplySchema),

  commit: oc
    .meta(openapi({ method: 'POST', path: '/move/commit' }))
    .input(NoInputSchema)
    .output(MoveCommitReplySchema),

  abort: oc
    .meta(openapi({ method: 'POST', path: '/move/abort' }))
    .input(NoInputSchema)
    .output(MoveCommitReplySchema),
};
