import {
  EmptySchema,
  HostKeyInfoSchema,
  HostKeySchema,
  HostUrlSchema,
  ImpRefSchema,
  NoInputSchema,
  ThumbprintSchema,
  TrustedHostNameSchema,
  TrustedHostSchema,
  procedure,
} from '@impz/api/public';
import type { PublicPart } from '@impz/api/public';
import * as z from 'zod';
import {
  MoveRefSchema,
  MoveStatusInputSchema,
  MoveTargetSchema,
  MoveTicketSchema,
} from './move-ticket-schema';

const COMMON = {
  refusals: [],
  answersWithin: null,
  whenCallerLeaves: 'goes on',
  canRepeat: true,
  onClaimedImp: 'names no imp',
} as const;

const READ_ANY = { ...COMMON, access: { scope: 'read', on: 'any' } } as const;
const READ_HOST = { ...COMMON, access: { scope: 'read', on: 'host' } } as const;
const MANAGE_HOST = { ...COMMON, access: { scope: 'manage', on: 'host' } } as const;
const MOVED_IMP = z.object({ name: z.string() });

export const PUBLIC = {
  // where a move of the imp stands on this host, left out when none is open
  impFields: { move: z.enum(['sending', 'moved', 'receiving']).optional() },
  claimCodes: ['MOVING', 'MOVED', 'ARRIVING'],
  errors: {
    MOVING: {
      status: 409,
      message: 'The imp is moving between hosts',
      data: z.object({ retryAfterS: z.int().positive() }),
    },
    MOVED: { status: 409, message: 'Another host has this imp now', data: MOVED_IMP },
    ARRIVING: { status: 409, message: 'The imp is still on its way here', data: MOVED_IMP },
    COLD: { status: 409, message: 'The other host cannot wake the memory of this imp' },
    ON_NETWORK: { status: 409, message: 'The imp sleeps on a private network' },
    NEVER_WOKEN: { status: 409, message: 'The imp has not woken since it was forked' },
    PEER_UNREACHABLE: { status: 502, message: 'The other host did not answer' },
    TOO_MANY_MOVES: { status: 429, message: 'The other host takes too many imps already' },
    UNTRUSTED_HOST: { status: 409, message: 'One of the hosts does not trust the other' },
  },
  procedures: {
    moves: {
      // Moves the whole imp, its disk, memory and checkpoints, to a trusted host. It answers once the
      // imp is stopped and its disk is copied here, and `moves.status` tells how the move ends. `stop`
      // ends the leases of the imp and drops its memory.
      send: procedure({
        access: { on: 'imp', scope: 'manage', fields: ['name'], isCopied: true },
        refusals: [
          'COLD',
          'CONFLICT',
          'DISK_FULL',
          'INVALID_STATE',
          'NEVER_WOKEN',
          'ON_NETWORK',
          'PEER_UNREACHABLE',
          'PRECONDITION_FAILED',
          'TOO_MANY_MOVES',
          'UNTRUSTED_HOST',
        ],
        may: ['stop'],
        answersWithin: { hours: 1 },
        whenCallerLeaves: 'goes on',
        canRepeat: false,
        onClaimedImp: 'refused',
      })
        .input(
          z.strictObject({
            name: ImpRefSchema,
            to: MoveTargetSchema,
            stop: z.boolean().optional(),
          }),
        )
        .output(z.object({ ticket: z.uuid() })),

      // With `waitSeconds`, answers when the move is in another phase, or after that time
      status: procedure({
        ...READ_ANY,
        refusals: ['NOT_FOUND', 'SERVICE_UNAVAILABLE'],
        answersWithin: { seconds: 120 },
        whenCallerLeaves: 'ends',
      })
        .input(MoveStatusInputSchema)
        .output(MoveTicketSchema),

      // the open moves that the caller may ask about, oldest first
      list: procedure(READ_ANY).input(NoInputSchema).output(z.array(MoveTicketSchema).readonly()),

      abort: procedure({
        ...READ_ANY,
        refusals: ['CONFLICT', 'NOT_FOUND'],
        answersWithin: { seconds: 120 },
      })
        .input(MoveRefSchema)
        .output(MoveTicketSchema),
    },
    hosts: {
      // a public key is public, as the identity keys are
      readKey: procedure(READ_ANY).input(NoInputSchema).output(HostKeyInfoSchema),

      // Whether this host trusts a key, asked by the thumbprint of the key, so a caller that may move
      // one imp, and not read the host, can still check that its host trusts the other host of a move.
      checkTrust: procedure(READ_ANY)
        .input(z.strictObject({ issuer: HostKeySchema.shape.kid, thumbprint: ThumbprintSchema }))
        .output(z.object({ trust: z.enum(['trusted', 'unknown', 'other-key']) })),

      listTrusted: procedure(READ_HOST).input(NoInputSchema).output(z.array(TrustedHostSchema)),

      // The same name, issuer, key and URL again sets only `isGrantsKept`, absent being false. Another
      // key or URL under the name, or the issuer under another name, fails with CONFLICT. The URL is
      // where a move to the host goes.
      trust: procedure({ ...MANAGE_HOST, refusals: ['BAD_REQUEST', 'CONFLICT'] })
        .input(
          z.strictObject({
            name: TrustedHostNameSchema,
            key: HostKeySchema,
            url: HostUrlSchema.optional(),
            isGrantsKept: z.boolean().optional(),
          }),
        )
        .output(TrustedHostSchema),

      untrust: procedure({ ...MANAGE_HOST, refusals: ['NOT_FOUND'] })
        .input(z.strictObject({ name: TrustedHostNameSchema }))
        .output(EmptySchema),
    },
  },
} as const satisfies PublicPart;
