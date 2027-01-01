import * as z from 'zod';
import { ImpRefSchema } from '../schemas/imp-ref-schema';
import {
  MoveSendInputSchema,
  MoveSetSentSchema,
  MoveStatusSchema,
} from '../schemas/move-status-schema';
import { ACCESS } from './access';
import { contractBase as base, stopContractBase } from './contract-base';
import { IMP_ERRORS } from './imp-errors';
import { impsContract } from './imps-contract';

export const callerContract = {
  imps: impsContract,

  // a move hands the whole imp, its disk, memory and checkpoints, to another host over a set
  moves: {
    send: stopContractBase
      .errors({ VM_ALIVE: IMP_ERRORS.VM_ALIVE })
      .meta(ACCESS.manageImpNoGrantable)
      .input(MoveSendInputSchema)
      .output(MoveSetSentSchema),

    status: base
      .meta(ACCESS.readImp)
      .input(z.strictObject({ name: ImpRefSchema }))
      .output(MoveStatusSchema),

    abort: base
      .meta(ACCESS.manageImp)
      .input(z.strictObject({ name: ImpRefSchema }))
      .output(MoveStatusSchema),
  },
};
