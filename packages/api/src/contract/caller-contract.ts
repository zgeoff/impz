import { asyncIteratorObject } from '@orpc/contract';
import * as z from 'zod';
import { DockerfilePathSchema } from '../protocols/build-context-query-schema';
import { ApiCallSchema } from '../schemas/api-call-schema';
import {
  BackupCheckSubsetSchema,
  BackupRestoreSchema,
  BackupRunSchema,
  BackupStatusSchema,
} from '../schemas/backup-status-schema';
import { CheckpointRefSchema } from '../schemas/checkpoint-ref-schema';
import {
  CheckpointDetailSchema,
  CheckpointSchema,
  KeptCheckpointSchema,
} from '../schemas/checkpoint-schema';
import { EmptySchema } from '../schemas/empty-schema';
import { FileContentSchema, FilePathSchema } from '../schemas/file-path-schema';
import {
  IdentityStageKeyInputSchema,
  IdentityTrustDocumentSchema,
} from '../schemas/identity-trust-document-schema';
import { ImageAddInputSchema } from '../schemas/image-add-input-schema';
import { ImageBuildRunSchema } from '../schemas/image-build-run-schema';
import { ImageOpEventSchema } from '../schemas/image-op-event-schema';
import { ImageSchema } from '../schemas/image-schema';
import { EventCursorSchema, EventPageSchema, ImpEventSchema } from '../schemas/imp-event-schema';
import { ImpRefInputSchema } from '../schemas/imp-ref-input-schema';
import { ImpRefSchema } from '../schemas/imp-ref-schema';
import { ImpSchema } from '../schemas/imp-schema';
import { LeaseLabelSchema, LeaseSchema, LeaseTtlSchema } from '../schemas/lease-schema';
import {
  MoveIssuerSchema,
  MovePlanSchema,
  MoveResumeInputSchema,
  MoveSendInputSchema,
  MoveSetSentSchema,
  MoveStatusSchema,
  MoveTicketSchema,
  WarmHostInputSchema,
  WarmHostSchema,
  WarmMoveInputSchema,
} from '../schemas/move-status-schema';
import { NameInputSchema } from '../schemas/name-input-schema';
import { NameSchema } from '../schemas/name-schema';
import { NetworkJoinSchema, NetworkSchema } from '../schemas/network-schema';
import { NoInputSchema } from '../schemas/no-input-schema';
import {
  OAuthClientReferenceSchema,
  OAuthClientSchema,
  OAuthEnrollmentSchema,
  OAuthGrantSchema,
  OAuthPasskeySchema,
  RedirectUrisSchema,
} from '../schemas/oauth-client-schema';
import { ProjectNameSchema } from '../schemas/project-name-schema';
import { SecretAddSchema } from '../schemas/secret-add-schema';
import {
  AuditEntrySchema,
  GrantFilterInputSchema,
  GrantSchema,
  RefusedRequestSchema,
  SecretAddedSchema,
  SecretNameSchema,
  SecretSchema,
} from '../schemas/secret-schema';
import {
  SERVICE_LOG_MAX_LINES,
  ServiceDefSchema,
  ServiceListSchema,
  ServiceLogSchema,
  ServiceNameSchema,
} from '../schemas/service-schema';
import {
  SessionLogDeleteInputSchema,
  SessionLogListInputSchema,
  SessionLogReadInputSchema,
  SessionLogReadSchema,
  SessionLogSchema,
} from '../schemas/session-log-schema';
import { SessionNameSchema, SessionSchema } from '../schemas/session-schema';
import { DatabaseCopySchema, StorageGcSchema } from '../schemas/storage-gc-schema';
import { SystemFeaturesInfoSchema, SystemInfoSchema } from '../schemas/system-info-schema';
import { ACCESS } from './access';
import { accessMeta } from './access-meta';
import { contractBase as base } from './contract-base';
import { hostsContract } from './hosts-contract';
import { impsContract } from './imps-contract';
import { tokensContract } from './tokens-contract';

// A lease labelled `hold` never blocks a sleep, so it would hold nothing.
const LeaseInputSchema = z.strictObject({
  name: ImpRefSchema,
  label: LeaseLabelSchema.refine((label) => label !== 'hold', 'hold is the label imps.hold writes'),
  ttlSeconds: LeaseTtlSchema,
});

const ImageBuildInputSchema = z.strictObject({
  // Absolute, so docker build cannot read it as a flag.
  contextDir: z.string().startsWith('/'),
  name: NameSchema,
  dockerfile: DockerfilePathSchema.optional(),

  logs: z.boolean().optional(),
});

// An upload names its image and Dockerfile when it sends the context.
const ImageBuildStreamInputSchema = z.union([
  ImageBuildInputSchema,
  z.strictObject({ upload: z.string().min(1), logs: z.boolean().optional() }),
]);

export const CheckpointCreateInputSchema = z.strictObject({
  name: ImpRefSchema,
  label: z.string().min(1).max(64).optional(),
});

export const callerContract = {
  imps: impsContract,

  leases: {
    acquire: base.meta(ACCESS.execImp).input(LeaseInputSchema).output(LeaseSchema),

    renew: base.meta(ACCESS.execImp).input(LeaseInputSchema).output(LeaseSchema),

    release: base
      .meta(ACCESS.execImp)
      .input(z.strictObject({ name: ImpRefSchema, label: LeaseLabelSchema }))
      .output(z.object({ released: z.boolean() })),

    list: base
      .meta(accessMeta({ access: { scope: 'exec', on: 'any', audit: false } }))
      .input(z.strictObject({ name: ImpRefSchema.optional(), label: LeaseLabelSchema.optional() }))
      .output(z.array(LeaseSchema)),
  },

  // a move hands the whole imp, its disk and checkpoints, to another host;
  // on the target a ticket takes in an image and grants, which are host-wide
  moves: {
    prepare: base
      .meta(ACCESS.manageImpNoGrantable)
      .input(
        z.strictObject({
          name: ImpRefSchema,
          stop: z.boolean().optional(),

          force: z.boolean().optional(),
          targetStorage: z.enum(['xfs', 'zfs']).optional(),
          target: WarmHostInputSchema.optional(),
        }),
      )
      .output(MovePlanSchema),

    facts: base.meta(ACCESS.manageHost).input(NoInputSchema).output(WarmHostSchema),

    receive: base
      .meta(ACCESS.manageHost)
      .input(
        z.strictObject({
          name: NameSchema,

          // the sending host's issuer, whose requests the ticket takes; needed with `signedMoves`
          from: MoveIssuerSchema.optional(),

          // the project the imp sits in on the source; a name is free per project
          project: ProjectNameSchema.nullable().optional(),
          bytes: z.int().nonnegative(),
          warm: WarmMoveInputSchema.optional(),
        }),
      )
      .output(MoveTicketSchema),

    send: base
      .meta(ACCESS.manageImpNoGrantable)
      .input(MoveSendInputSchema)
      .output(z.union([MoveStatusSchema, MoveSetSentSchema])),

    status: base
      .meta(ACCESS.readImp)
      .input(z.strictObject({ name: ImpRefSchema }))
      .output(MoveStatusSchema),

    // the ID or reference of the imp that waits for its commit
    reissue: base
      .meta(ACCESS.manageHost)
      .input(z.strictObject({ name: ImpRefSchema, from: MoveIssuerSchema.optional() }))
      .output(MoveTicketSchema),

    resume: base
      .meta(ACCESS.manageImpNoGrantable)
      .input(MoveResumeInputSchema)
      .output(MoveStatusSchema),

    abort: base
      .meta(ACCESS.manageImp)
      .input(z.strictObject({ name: ImpRefSchema }))
      .output(MoveStatusSchema),
  },

  checkpoints: {
    create: base.meta(ACCESS.manageImp).input(CheckpointCreateInputSchema).output(CheckpointSchema),

    list: base.meta(ACCESS.readImp).input(ImpRefInputSchema).output(z.array(CheckpointSchema)),

    restore: base
      .meta(ACCESS.manageImp)
      .input(z.strictObject({ name: ImpRefSchema, checkpoint: CheckpointRefSchema }))
      .output(ImpSchema),

    delete: base
      .meta(ACCESS.manageImp)
      .input(z.strictObject({ name: ImpRefSchema, checkpoint: CheckpointRefSchema }))
      .output(EmptySchema),

    // A pin keeps a checkpoint after its imp is destroyed. A caller scoped to some imps drops only
    // its own pin, and only while the imp lives.
    pin: base
      .meta(ACCESS.manageImp)
      .input(z.strictObject({ name: ImpRefSchema, checkpoint: CheckpointRefSchema }))
      .output(EmptySchema),

    unpin: base
      .meta(ACCESS.manageImp)
      .input(z.strictObject({ name: ImpRefSchema, checkpoint: CheckpointRefSchema }))
      .output(EmptySchema),

    // `list` keeps the public checkpoint shape; this adds what a pin and a seal show
    listDetails: base
      .meta(ACCESS.readImp)
      .input(ImpRefInputSchema)
      .output(z.array(CheckpointDetailSchema)),

    // the checkpoints that pins keep after their imps were destroyed
    listKept: base.meta(ACCESS.readHost).input(NoInputSchema).output(z.array(KeptCheckpointSchema)),

    unpinKept: base
      .meta(ACCESS.manageHost)
      .input(z.strictObject({ checkpoint: CheckpointRefSchema }))
      .output(EmptySchema),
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
    // build, a template or a delete stays host-wide
    add: base.meta(ACCESS.manageImage).input(ImageAddInputSchema).output(ImageSchema),

    build: base.meta(ACCESS.manageHost).input(ImageBuildInputSchema).output(ImageSchema),

    addStream: base
      .meta(accessMeta({ access: { scope: 'manage', on: 'image', audit: 'refusals' } }))
      .input(ImageAddInputSchema)
      .output(asyncIteratorObject(ImageOpEventSchema)),
    buildStream: base
      .meta(accessMeta({ access: { scope: 'manage', on: 'host', audit: 'refusals' } }))
      .input(ImageBuildStreamInputSchema)
      .output(asyncIteratorObject(ImageOpEventSchema)),

    // a running build's steps show its Dockerfile's commands: host-wide
    builds: base.meta(ACCESS.readHost).input(NoInputSchema).output(z.array(ImageBuildRunSchema)),

    delete: base.meta(ACCESS.manageHost).input(NameInputSchema).output(EmptySchema),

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

  exec: {
    ticket: base
      .meta(
        accessMeta({ access: { scope: 'exec', on: 'imp', fields: ['name'], audit: 'refusals' } }),
      )
      .input(ImpRefInputSchema)
      .output(z.object({ ticket: z.string(), expiresAt: z.date() })),
  },

  sessions: {
    list: base.meta(ACCESS.readImp).input(ImpRefInputSchema).output(z.array(SessionSchema)),

    kill: base
      .meta(ACCESS.execImp)
      .input(z.strictObject({ name: ImpRefSchema, session: SessionNameSchema }))
      .output(EmptySchema),

    // a session's output can hold anything its program printed: reading or
    // deleting it is for those who may attach, and each read is audited
    logs: base
      .meta(ACCESS.readImp)
      .input(SessionLogListInputSchema)
      .output(z.array(SessionLogSchema)),

    readLog: base
      .meta(ACCESS.execImp)
      .input(SessionLogReadInputSchema)
      .output(SessionLogReadSchema),

    deleteLog: base
      .meta(ACCESS.execImp)
      .input(SessionLogDeleteInputSchema)
      .output(z.object({ deleted: z.int().nonnegative() })),
  },

  // a service runs a command as an exec does, and its log can hold
  // anything the command prints
  services: {
    list: base.meta(ACCESS.readImp).input(ImpRefInputSchema).output(ServiceListSchema),

    add: base
      .meta(ACCESS.execImp)
      .input(
        z.strictObject({
          name: ImpRefSchema,
          service: ServiceDefSchema,
          replace: z.boolean().optional(),
        }),
      )
      .output(EmptySchema),

    remove: base
      .meta(ACCESS.execImp)
      .input(z.strictObject({ name: ImpRefSchema, service: ServiceNameSchema }))
      .output(EmptySchema),

    restart: base
      .meta(ACCESS.execImp)
      .input(z.strictObject({ name: ImpRefSchema, service: ServiceNameSchema }))
      .output(EmptySchema),

    logs: base
      .meta(ACCESS.execImp)
      .input(
        z.strictObject({
          name: ImpRefSchema,
          service: ServiceNameSchema.optional(),
          lines: z.int().min(0).max(SERVICE_LOG_MAX_LINES).optional(),
          follow: z.boolean().optional(),
        }),
      )
      .output(asyncIteratorObject(ServiceLogSchema)),
  },

  // whoever may run a command in the imp may write a file there as root
  files: {
    write: base
      .meta(ACCESS.execImp)
      .input(
        z.strictObject({ name: ImpRefSchema, path: FilePathSchema, content: FileContentSchema }),
      )
      .output(z.object({ path: z.string() })),

    remove: base
      .meta(ACCESS.execImp)
      .input(z.strictObject({ name: ImpRefSchema, path: FilePathSchema }))
      .output(z.object({ removed: z.boolean() })),
  },

  // secrets belong to the host: a grant hands one to an imp, so a token
  // limited to some imps could grant itself any secret
  secrets: {
    add: base.meta(ACCESS.manageHost).input(SecretAddSchema).output(SecretAddedSchema),

    list: base.meta(ACCESS.readAny).input(NoInputSchema).output(z.array(SecretSchema)),

    refresh: base
      .meta(ACCESS.manageHost)
      .input(z.strictObject({ name: SecretNameSchema }))
      .output(SecretSchema),

    delete: base
      .meta(ACCESS.manageHost)
      .input(z.strictObject({ name: SecretNameSchema }))
      .output(EmptySchema),
  },

  // list shows the caller's imps only
  networks: {
    list: base.meta(ACCESS.readAny).input(NoInputSchema).output(z.array(NetworkSchema)),

    create: base.meta(ACCESS.manageHost).input(NameInputSchema).output(NetworkSchema),

    delete: base.meta(ACCESS.manageHost).input(NameInputSchema).output(EmptySchema),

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

  grants: {
    add: base
      .meta(ACCESS.manageGrant)
      .input(
        z.strictObject({
          name: ImpRefSchema,
          secret: SecretNameSchema,

          // null clears the grant's filter; left out keeps it
          filter: GrantFilterInputSchema.nullable().optional(),

          // fails with CONFLICT when the secret's generation differs
          generation: z.string().optional(),
        }),
      )
      .output(EmptySchema),

    delete: base
      .meta(ACCESS.manageGrant)
      .input(z.strictObject({ name: ImpRefSchema, secret: SecretNameSchema }))
      .output(EmptySchema),

    list: base.meta(ACCESS.readImp).input(ImpRefInputSchema).output(z.array(SecretNameSchema)),

    details: base.meta(ACCESS.readImp).input(ImpRefInputSchema).output(z.array(GrantSchema)),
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

    calls: base
      .meta(ACCESS.readAny)
      .input(
        z.strictObject({
          name: ImpRefSchema.optional(),
          limit: z.int().min(1).max(1000).optional(),
        }),
      )
      .output(z.array(ApiCallSchema)),
  },

  events: {
    stream: base
      .meta(ACCESS.readAny)
      .input(EventCursorSchema.optional())
      .output(asyncIteratorObject(ImpEventSchema)),

    list: base
      .meta(ACCESS.readAny)
      .input(EventCursorSchema.extend({ limit: z.int().min(1).max(1000).optional() }))
      .output(EventPageSchema),
  },

  system: {
    info: base.meta(ACCESS.readAny).input(NoInputSchema).output(SystemInfoSchema),

    features: base.meta(ACCESS.readAny).input(NoInputSchema).output(SystemFeaturesInfoSchema),

    gc: base
      .meta(ACCESS.manageHost)
      .input(
        z.strictObject({
          dryRun: z.boolean().optional(),
          orphans: z.boolean().optional(),

          secretFiles: z.boolean().optional(),
          removeSecretFiles: z.boolean().optional(),
        }),
      )
      .output(StorageGcSchema),

    // the copy holds every imp, token hash and grant
    copyDatabase: base
      .meta(ACCESS.manageHost)
      .input(z.strictObject({ name: NameSchema.optional() }))
      .output(DatabaseCopySchema),
  },

  identity: {
    // public keys only
    jwks: base.meta(ACCESS.readAny).input(NoInputSchema).output(IdentityTrustDocumentSchema),

    stageKey: base
      .meta(ACCESS.manageHost)
      .input(IdentityStageKeyInputSchema)
      .output(IdentityTrustDocumentSchema),
  },

  oauth: {
    clients: {
      list: base.meta(ACCESS.manageHost).input(NoInputSchema).output(z.array(OAuthClientSchema)),

      add: base
        .meta(ACCESS.manageHost)
        .input(z.strictObject({ name: NameSchema, redirectUris: RedirectUrisSchema }))
        .output(OAuthClientSchema),

      // client: a client ID, or a name that only one client holds
      update: base
        .meta(ACCESS.manageHost)
        .input(
          z.strictObject({ client: OAuthClientReferenceSchema, redirectUris: RedirectUrisSchema }),
        )
        .output(OAuthClientSchema),

      delete: base
        .meta(ACCESS.manageHost)
        .input(z.strictObject({ client: OAuthClientReferenceSchema }))
        .output(EmptySchema),
    },

    grants: {
      list: base.meta(ACCESS.manageHost).input(NoInputSchema).output(z.array(OAuthGrantSchema)),

      delete: base
        .meta(ACCESS.manageHost)
        .input(z.strictObject({ id: z.string().min(1).max(64) }))
        .output(EmptySchema),
    },

    // The owner's passkeys, which approve each sign-in on the consent page.
    passkeys: {
      list: base.meta(ACCESS.manageHost).input(NoInputSchema).output(z.array(OAuthPasskeySchema)),

      enroll: base.meta(ACCESS.manageHost).input(NoInputSchema).output(OAuthEnrollmentSchema),

      delete: base
        .meta(ACCESS.manageHost)
        .input(z.strictObject({ id: z.string().min(1).max(512) }))
        .output(EmptySchema),

      // every passkey, and each sign-in in progress
      reset: base.meta(ACCESS.manageHost).input(NoInputSchema).output(EmptySchema),
    },
  },

  tokens: tokensContract,

  hosts: hostsContract,
};

export type CallerContract = typeof callerContract;
