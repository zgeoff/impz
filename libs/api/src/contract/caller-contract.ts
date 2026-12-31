import * as z from 'zod';
import { EmptySchema } from '../schemas/empty-schema';
import {
  IdentityStageKeyInputSchema,
  IdentityTrustDocumentSchema,
} from '../schemas/identity-trust-document-schema';
import { ImpRefInputSchema } from '../schemas/imp-ref-input-schema';
import { ImpRefSchema } from '../schemas/imp-ref-schema';
import {
  MoveSendInputSchema,
  MoveSetSentSchema,
  MoveStatusSchema,
} from '../schemas/move-status-schema';
import { NameInputSchema } from '../schemas/name-input-schema';
import { NameSchema } from '../schemas/name-schema';
import { NetworkJoinSchema, NetworkSchema } from '../schemas/network-schema';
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

  // list shows the caller's imps only
  networks: {
    list: base.meta(ACCESS.readAny).input(NoInputSchema).output(z.array(NetworkSchema)),

    create: base.meta(ACCESS.manageHost).input(NameInputSchema).output(NetworkSchema),

    remove: base.meta(ACCESS.manageHost).input(NameInputSchema).output(EmptySchema),

    join: base
      .meta(ACCESS.manageImp)
      .input(z.strictObject({ network: NameSchema, name: ImpRefSchema }))
      .output(NetworkJoinSchema),

    warnings: base.meta(ACCESS.readImp).input(ImpRefInputSchema).output(z.array(z.string())),

    leave: base
      .meta(ACCESS.manageImp)
      .input(z.strictObject({ network: NameSchema, name: ImpRefSchema }))
      .output(NetworkSchema),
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
