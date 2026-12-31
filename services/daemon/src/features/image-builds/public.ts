import {
  DockerfilePathSchema,
  ImageBuildRunSchema,
  ImageOpEventSchema,
  ImageSchema,
  NameSchema,
  NoInputSchema,
  procedure,
} from '@impz/api/public';
import type { PublicPart } from '@impz/api/public';
import { asyncIteratorObject } from '@orpc/contract';
import * as z from 'zod';

const HostBuildSchema = z.strictObject({
  // impd reads the folder, and a relative path would start at impd's own working folder
  contextDir: z.string().startsWith('/'),
  name: NameSchema,
  dockerfile: DockerfilePathSchema.optional(),
  logs: z.boolean().optional(),
});

// An upload names its image and Dockerfile when it sends the context.
const BuildStreamSchema = z.union([
  HostBuildSchema,
  z.strictObject({ upload: z.string().min(1), logs: z.boolean().optional() }),
]);

const BUILD = {
  access: { on: 'host', scope: 'manage' },
  refusals: [
    'BAD_GATEWAY',
    'BAD_REQUEST',
    'BUILD_FAILED',
    'CONFLICT',
    'DISK_FULL',
    'PRECONDITION_FAILED',
    'SERVICE_UNAVAILABLE',
    'TOO_MANY_REQUESTS',
  ],
  may: ['start'],
  answersWithin: { hours: 24 },
  whenCallerLeaves: 'ends',
  canRepeat: true,
  onClaimedImp: 'names no imp',
} as const;

export const PUBLIC = {
  errors: {
    BUILD_FAILED: {
      status: 422,
      message: 'The image build failed',
      data: z.object({
        // null when the build ended outside a step, or with no exit code
        step: z.string().nullable(),
        exitCode: z.int().nullable(),

        // the last of what the build wrote
        lines: z.array(z.string()),
      }),
    },
  },
  procedures: {
    images: {
      build: procedure(BUILD).input(HostBuildSchema).output(ImageSchema),
      buildStream: procedure({
        ...BUILD,
        access: { ...BUILD.access, audit: 'refusals' },
        refusals: [...BUILD.refusals, 'NOT_FOUND'],
        answersWithin: null,

        // an upload is taken once
        canRepeat: false,
      })
        .input(BuildStreamSchema)
        .output(asyncIteratorObject(ImageOpEventSchema)),

      // a running build's steps show its Dockerfile's commands: host-wide
      builds: procedure({
        access: { on: 'host', scope: 'read' },
        refusals: [],
        answersWithin: null,
        whenCallerLeaves: 'ends',
        canRepeat: true,
        onClaimedImp: 'names no imp',
      })
        .input(NoInputSchema)
        .output(z.array(ImageBuildRunSchema)),
    },
  },
} as const satisfies PublicPart;
