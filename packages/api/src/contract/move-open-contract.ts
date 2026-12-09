import { oc } from '@orpc/contract';
import { openapi } from '@orpc/openapi';
import { MoveOpenReplySchema, MoveOpenSchema } from '../schemas/move-offer-schema';

// The call that a sender signs to open a move over a set. The receiver mints the ticket, and the
// sender names the set after it.
export const moveOpenContract = {
  open: oc
    .meta(openapi({ method: 'POST', path: '/move/open' }))
    .input(MoveOpenSchema)
    .output(MoveOpenReplySchema),
};
