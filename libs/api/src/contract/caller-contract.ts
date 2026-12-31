import { asyncIteratorObject } from '@orpc/contract';
import * as z from 'zod';
import {
  BackupCheckSubsetSchema,
  BackupRestoreSchema,
  BackupRunSchema,
  BackupStatusSchema,
} from '../schemas/backup-status-schema';
import { EmptySchema } from '../schemas/empty-schema';
import {
  IdentityStageKeyInputSchema,
  IdentityTrustDocumentSchema,
} from '../schemas/identity-trust-document-schema';
import { ImageAddInputSchema } from '../schemas/image-add-input-schema';
import { ImageOpEventSchema } from '../schemas/image-op-event-schema';
import { ImageSchema } from '../schemas/image-schema';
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
import { accessMeta } from './access-meta';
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

  // a backup holds every imp; a restore can replace any of them
  backups: {
    run: base.meta(ACCESS.manageHost).input(NoInputSchema).output(BackupRunSchema),

    list: base.meta(ACCESS.readHost).input(NoInputSchema).output(BackupStatusSchema),

    restore: base
      .meta(ACCESS.manageHost)
      .input(
        z.strictObject({
          name: ImpRefSchema.optional(),
          all: z.boolean().optional(),
          at: z.date().optional(),

          as: NameSchema.optional(),

          merge: z.boolean().optional(),
        }),
      )
      .output(BackupRestoreSchema),

    check: base
      .meta(ACCESS.manageHost)
      .input(z.strictObject({ subset: BackupCheckSubsetSchema.optional() }))
      .output(EmptySchema),
  },

  images: {
    list: base.meta(ACCESS.readAny).input(NoInputSchema).output(z.array(ImageSchema)),

    // an image is the host's, but a token for some imps may add, pin and
    // unpin one under its own names from the registry path it was given; a
    // template or a delete stays host-wide
    add: base.meta(ACCESS.manageImage).input(ImageAddInputSchema).output(ImageSchema),

    addStream: base
      .meta(accessMeta({ access: { scope: 'manage', on: 'image', audit: 'refusals' } }))
      .input(ImageAddInputSchema)
      .output(asyncIteratorObject(ImageOpEventSchema)),

    remove: base.meta(ACCESS.manageHost).input(NameInputSchema).output(EmptySchema),

    pin: base.meta(ACCESS.manageHeldImage).input(NameInputSchema).output(ImageSchema),
    unpin: base.meta(ACCESS.manageHeldImage).input(NameInputSchema).output(ImageSchema),

    // sets an alias, or moves it when it exists; host-wide, as a delete is
    alias: base
      .meta(ACCESS.manageHost)

      // create: true fails with CONFLICT when the alias exists
      .input(
        z.strictObject({ alias: NameSchema, image: NameSchema, create: z.boolean().optional() }),
      )
      .output(ImageSchema),
    unalias: base
      .meta(ACCESS.manageHost)
      .input(z.strictObject({ alias: NameSchema }))
      .output(EmptySchema),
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
