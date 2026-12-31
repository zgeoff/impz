import * as z from 'zod';
import {
  IdentityStageKeyInputSchema,
  IdentityTrustDocumentSchema,
} from '../schemas/identity-trust-document-schema';
import { ImpRefSchema } from '../schemas/imp-ref-schema';
import {
  MoveSendInputSchema,
  MoveSetSentSchema,
  MoveStatusSchema,
} from '../schemas/move-status-schema';
import { NoInputSchema } from '../schemas/no-input-schema';
import { AuditEntrySchema, RefusedRequestSchema } from '../schemas/secret-schema';
import { ACCESS } from './access';
import { contractBase as base, stopContractBase } from './contract-base';
import { hostsContract } from './hosts-contract';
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

  audit: {
    list: base
      .meta(ACCESS.readAny)
      .input(
        z.strictObject({
          name: ImpRefSchema.optional(),
          limit: z.int().min(1).max(1000).optional(),
        }),
      )
      .output(z.array(AuditEntrySchema)),

    refused: base
      .meta(ACCESS.readAny)
      .input(
        z.strictObject({
          name: ImpRefSchema.optional(),
          limit: z.int().min(1).max(1000).optional(),
        }),
      )
      .output(z.array(RefusedRequestSchema)),
  },

  identity: {
    // public keys only
    jwks: base.meta(ACCESS.readAny).input(NoInputSchema).output(IdentityTrustDocumentSchema),

    stageKey: base
      .meta(ACCESS.manageHost)
      .input(IdentityStageKeyInputSchema)
      .output(IdentityTrustDocumentSchema),
  },

  hosts: hostsContract,
};
