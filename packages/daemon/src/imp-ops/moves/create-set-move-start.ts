import { formatImpRef } from '@impz/api';
import type { MoveOpenReply } from '@impz/api';
import {
  defineOperation,
  readOpenOperations,
  readOperation,
  readOperationsOfKind,
} from '@impz/durable';
import type { OperationDefinition, OperationRunner, OperationState } from '@impz/durable';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import type { LockedImp } from '../../imps/imps/imp-lock';
import type { Imps } from '../../imps/imps/imp-service';
import { listCheckpoints } from '../../platform/db/checkpoint-record';
import { readImpById, writeImpMove } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { listLeases } from '../../platform/db/list-leases';
import type { ImpDatabase } from '../../platform/db/open-database';
import { formatImpTarget, readImpByTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { readMoveSend } from '../../platform/db/read-move-send';
import { readOpenSendTicket, readSendTicket } from '../../platform/db/read-send-ticket';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import {
  buildInvalidStateError,
  buildNotFoundError,
} from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { hashSecret } from '../../platform/secrets/hash-secret';
import { parseOpaqueToken } from '../../platform/secrets/parse-opaque-token';
import { ARTIFACT_CREATE_KIND } from '../../vm/storage/artifacts/constants';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { ARTIFACT_PUBLISH_KIND } from '../artifact-sets/constants';
import type { ArtifactSets } from '../artifact-sets/types';
import type { PeerRanges } from './build-peer-ranges';
import { buildPublicError } from './build-public-error';
import { MOVE_TICKET_PREFIX } from './build-ticket-header';
import type { SendTickets } from './create-send-tickets';
import { countDataBytes } from './move-frames';
import { MOVE_HEADER_ANNOTATION } from './move-header';
import { MOVE_START_KIND } from './move-start-kind';
import { openMoveOnPeer } from './open-move-on-peer';
import type { PeerSigner } from './peer-signer';
import { readMoveHeader } from './read-move-header';
import type { MoveHeaderDeps } from './read-move-header';
import type { PeerDeps } from './send-to-peer';

// A start whose ticket could not be recorded this long before the receiver's first-read deadline
// is undone: the receiver may be out of time before the sender is ready.
const RECORD_MARGIN_MS = 10 * 60 * 1000;
const HolderParamsSchema = z.object({ holder: z.string() });

const StartParamsSchema = z.object({
  requestId: z.string(),
  impId: z.string(),
  issuer: z.string(),
});

type StartParams = z.infer<typeof StartParamsSchema>;

// what the steps so far learned; each step that returns a result returns all of it
const ProgressSchema = z.object({
  bytes: z.int().nonnegative().optional(),
  diskBytes: z.int().positive().optional(),
  ticketId: z.string().optional(),
  secretSha256: z.string().optional(),
  firstReadByMs: z.int().optional(),
  artifactId: z.string().optional(),
});

type Progress = z.infer<typeof ProgressSchema>;

// the parts that only the composition root can reach, which are attached once impd has built them
export interface SetMoveStartParts {
  readonly imps: Pick<Imps, 'lockImp' | 'haltImp' | 'requireUnleased'>;
  readonly signer: Pick<PeerSigner, 'readIssuer'>;
  readonly peer: PeerDeps;
  readonly ranges: Pick<PeerRanges, 'isAllowed'>;
  readonly requirePeerUrl: (url: string) => string;
  readonly grants: MoveHeaderDeps['grants'];
  readonly egress: MoveHeaderDeps['egress'];
  readonly record: SendTickets['recordHash'];
  readonly now: () => number;
}

interface SetMoveStartDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'resolveImpPaths'>;
  readonly artifacts: Pick<ArtifactService, 'createArtifact' | 'releaseArtifact'>;
  readonly sets: Pick<ArtifactSets, 'publishSet' | 'releaseSet'>;
  readonly readParts: () => SetMoveStartParts;

  // the operation runner, which exists before startup recovery runs, and so before the parts
  readonly findRunner: () => OperationRunner<ImpTransaction>;
}

interface SetMoveStartRequest {
  readonly target: ImpTarget;

  // the receiver's issuer, which this host trusts
  readonly to: string;
}

interface SetMoveStartReply {
  readonly ticketId: string;
  readonly phase: 'open';
}

export interface SetMoveStart {
  readonly definition: OperationDefinition<StartParams, ImpTransaction>;
  readonly start: (request: Readonly<SetMoveStartRequest>) => Promise<SetMoveStartReply>;
}

// The sender's start of a move over a set, as a durable operation. Until its last step records
// the send ticket, a failure or a restart undoes every step and leaves the imp stopped, holding no
// set. Once the ticket exists, it owns the move, and no undo touches the imp or the set.
export function createSetMoveStart(deps: Readonly<SetMoveStartDeps>): SetMoveStart {
  const failures = new Map<string, Error>();

  // The caller's authority for the first step's lock. The mark step never runs again after a restart,
  // so the authority needs no record.
  const targets = new Map<string, ImpTarget>();

  const guard = async <T>(requestId: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));

      failures.set(requestId, failure);
      throw error;
    }
  };

  const readProgress = async (operationId: string): Promise<Progress> => {
    const operation = await readOperation(deps.db, operationId);

    return ProgressSchema.parse(operation?.result ?? {});
  };

  // the ticket is the move's own once recorded, so an undo leaves everything as it is
  const readHasSendTicket = async (impId: string): Promise<boolean> => {
    const ticket = await readOpenSendTicket(deps.db, impId);

    return ticket !== undefined;
  };

  // A restart recovers every open operation at once, so an artifact or set operation of this move
  // can still be writing its hold while the move's own undo runs. The undo waits for each to end,
  // and fails while one is still open, so a later run of it can't write a hold after the release.
  const settleOperations = async (holder: string): Promise<void> => {
    const runner = deps.findRunner();

    const created = await readOperationsOfKind(deps.db, ARTIFACT_CREATE_KIND);
    const published = await readOperationsOfKind(deps.db, ARTIFACT_PUBLISH_KIND);

    for (const operation of [...created, ...published]) {
      const params = HolderParamsSchema.safeParse(operation.params);

      if (isOpen(operation.state) && params.success && params.data.holder === holder) {
        await Promise.allSettled([runner.run(operation.id)]);

        const settled = await readOperation(deps.db, operation.id);

        if (settled !== null && isOpen(settled.state)) {
          throw new Error(
            `operation ${operation.id} for ${holder} is still ${settled.state}, so the undo waits for it`,
          );
        }
      }
    }
  };

  const releaseHeld = async (ticketId: string): Promise<void> => {
    const holder = `set:move/${ticketId}` as const;

    await settleOperations(holder);

    await deps.sets.releaseSet(`move/${ticketId}`);

    const held = await deps.db
      .selectFrom('artifact_holders')
      .select('artifact_id')
      .where('holder', '=', holder)
      .execute();

    for (const row of held) {
      await deps.artifacts.releaseArtifact(row.artifact_id, { holder });
    }
  };

  const definition = defineOperation<StartParams, ImpTransaction>({
    kind: MOVE_START_KIND,
    isRecoveryDeferred: true,
    parseParams: (value) => StartParamsSchema.parse(value),
    steps: {
      // Stops the imp and marks it, before the receiver hears of the move: from here no other
      // start, stream or sleep takes the imp.
      mark: {
        onRestart: 'fail',
        run: (ctx) =>
          guard(ctx.params.requestId, async () => {
            const parts = deps.readParts();

            const existing = await readImpById(deps.db, ctx.params.impId);

            if (existing === undefined) {
              throw buildNotFoundError('imp', ctx.params.impId);
            }

            const authorized = targets.get(ctx.params.requestId);

            invariant(authorized !== undefined, 'the mark ran with no target of its start');

            const sizes = await parts.imps.lockImp(authorized, async (imp) => {
              const name = formatImpRef(imp);

              if (imp.publicAuth !== null) {
                throw buildPublicError(name);
              }

              const send = await readMoveSend(deps.db, imp.id);
              const isTicketed = await readHasSendTicket(imp.id);

              // An operator's abort clears the mark of a start that has not recorded its ticket,
              // and that start's record would then land on this start's mark.
              const starts = await readOpenOperations(deps.db, { kind: MOVE_START_KIND });

              const isStarting = starts.some(
                (start) => start.targetId === imp.id && start.id !== ctx.operationId,
              );

              if (send !== undefined || isTicketed || isStarting) {
                throw new ImpdError('CONFLICT', { message: `${name} has a move already` });
              }

              if (imp.state !== 'running' && imp.state !== 'stopped') {
                throw buildInvalidStateError(imp.state, ['running', 'stopped'], 'move');
              }

              const stopped = await haltRunning(parts.imps, imp);

              // the undo is on record before the mark, so a restart between them is undone
              await ctx.writeUndo({});

              await withImpTransaction(deps.db, (trx, at) =>
                writeImpMove(trx, at, stopped.id, 'sending'),
              );

              // the move transfers the disk's data, as a stream move counts it, and the disk's
              // length bounds what the receiver accepts of the set
              return {
                bytes: await countDataBytes(deps.storage.resolveImpPaths(stopped.id).disk),
                diskBytes: stopped.diskBytes,
              };
            });

            return { result: sizes };
          }),

        undo: async (ctx) => {
          const isTicketed = await readHasSendTicket(ctx.params.impId);

          if (isTicketed) {
            return;
          }

          const imp = await readImpById(deps.db, ctx.params.impId);

          if (imp?.moveState === 'sending' && (await readMoveSend(deps.db, imp.id)) === undefined) {
            await withImpTransaction(deps.db, (trx, at) => writeImpMove(trx, at, imp.id, null));
          }
        },
      },

      // The receiver's ticket outlives a failed start by its first-read deadline and then expires.
      open: {
        onRestart: 'fail',
        run: (ctx) =>
          guard(ctx.params.requestId, async () => {
            const parts = deps.readParts();

            const progress = await readProgress(ctx.operationId);
            const imp = await readImpById(deps.db, ctx.params.impId);
            const host = await parts.signer.readIssuer(ctx.params.issuer);

            if (
              imp === undefined ||
              progress.bytes === undefined ||
              progress.diskBytes === undefined
            ) {
              throw buildNotFoundError('imp', ctx.params.impId);
            }

            if (host === null) {
              throw new ImpdError('PRECONDITION_FAILED', {
                message: `${ctx.params.issuer} is not a trusted host here any more`,
              });
            }

            const reply: MoveOpenReply = await openMoveOnPeer(
              { ...parts.peer, ranges: parts.ranges },
              { issuer: host.issuer, url: host.url },
              {
                name: imp.name,
                project: imp.project,
                bytes: progress.bytes,
                diskBytes: progress.diskBytes,
              },
            );

            const ticket = parseOpaqueToken(MOVE_TICKET_PREFIX, reply.ticket);

            if (ticket === null) {
              throw new ImpdError('PRECONDITION_FAILED', {
                message: `${host.issuer} answered with a ticket that is not <id>.<secret>`,
              });
            }

            if (
              (await readSendTicket(deps.db, ticket.id)) !== undefined ||
              (await deps.db
                .selectFrom('set_indexes')
                .select('name')
                .where('name', '=', `move/${ticket.id}`)
                .executeTakeFirst()) !== undefined
            ) {
              throw new ImpdError('CONFLICT', {
                message: `${host.issuer} chose a ticket id that this host uses already`,
              });
            }

            return {
              result: {
                bytes: progress.bytes,
                diskBytes: progress.diskBytes,
                ticketId: ticket.id,
                secretSha256: hashSecret(ticket.secret).toString('hex'),
                firstReadByMs: reply.firstReadByMs,
              },
            };
          }),
      },

      capture: {
        onRestart: 'fail',
        run: (ctx) =>
          guard(ctx.params.requestId, async () => {
            const progress = await readProgress(ctx.operationId);

            if (progress.ticketId === undefined) {
              throw new Error('the capture ran before the receiver opened a ticket');
            }

            // the undo is on record before the artifact exists, so a restart in between releases it
            await ctx.writeUndo({});

            const created = await deps.artifacts.createArtifact({
              kind: 'move-disk',
              origin: { impId: ctx.params.impId },
              source: { kind: 'imp-disk', impId: ctx.params.impId },
              holder: `set:move/${progress.ticketId}`,
            });

            if (created.kind === 'refused') {
              throw new ImpdError('CONFLICT', {
                message: `the disk could not be captured: ${created.refusal.code}`,
              });
            }

            return {
              result: {
                bytes: progress.bytes ?? 0,
                diskBytes: progress.diskBytes ?? 1,
                ticketId: progress.ticketId,
                secretSha256: progress.secretSha256 ?? '',
                firstReadByMs: progress.firstReadByMs ?? 0,
                artifactId: created.artifact.id,
              },
            };
          }),

        undo: async (ctx) => {
          const progress = await readProgress(ctx.operationId);
          const isTicketed = await readHasSendTicket(ctx.params.impId);

          if (progress.ticketId !== undefined && !isTicketed) {
            await releaseHeld(progress.ticketId);
          }
        },
      },

      publish: {
        onRestart: 'fail',
        run: (ctx) =>
          guard(ctx.params.requestId, async () => {
            const progress = await readProgress(ctx.operationId);

            if (progress.ticketId === undefined || progress.artifactId === undefined) {
              throw new Error('the publish ran before the disk was captured');
            }

            await ctx.writeUndo({});

            const imp = await readImpById(deps.db, ctx.params.impId);

            if (imp === undefined) {
              throw buildNotFoundError('imp', ctx.params.impId);
            }

            const parts = deps.readParts();

            await logSkipped({ db: deps.db, grants: parts.grants }, imp, parts.now());

            const header = await readMoveHeader(
              { db: deps.db, grants: parts.grants, egress: parts.egress },
              imp,
              {
                isImageIncluded: false,
                streams: null,
                warm: null,
                version: 1,
                isCheckpointsKept: false,
                isGrantsKept: false,
                leases: undefined,
              },
            );

            await deps.sets.publishSet({
              name: `move/${progress.ticketId}`,
              repository: 'peer',
              artifactIds: [progress.artifactId],
              holder: `set:move/${progress.ticketId}`,
              annotations: { [MOVE_HEADER_ANNOTATION]: JSON.stringify(header) },
            });

            return {};
          }),

        undo: async (ctx) => {
          const progress = await readProgress(ctx.operationId);
          const isTicketed = await readHasSendTicket(ctx.params.impId);

          if (progress.ticketId !== undefined && !isTicketed) {
            await settleOperations(`set:move/${progress.ticketId}`);

            await deps.sets.releaseSet(`move/${progress.ticketId}`);
          }
        },
      },

      // Last: the ticket's record is what makes the move the receiver's to read. A restart in the
      // middle finds out whether the record was written, and finishes if it was.
      record: {
        onRestart: 'unknown',
        run: (ctx) =>
          guard(ctx.params.requestId, async () => {
            const parts = deps.readParts();

            const progress = await readProgress(ctx.operationId);

            if (
              progress.ticketId === undefined ||
              progress.secretSha256 === undefined ||
              progress.firstReadByMs === undefined
            ) {
              throw new Error('the record ran before the receiver opened a ticket');
            }

            if (progress.firstReadByMs - parts.now() < RECORD_MARGIN_MS) {
              throw new ImpdError('PRECONDITION_FAILED', {
                message: 'the receiver would stop waiting for the set before this host is ready',
              });
            }

            await parts.record({
              impId: ctx.params.impId,
              peerIssuer: ctx.params.issuer,
              ticketId: progress.ticketId,
              secretSha256: progress.secretSha256,
            });

            return {};
          }),

        resolve: async (ctx) => {
          const progress = await readProgress(ctx.operationId);

          const ticket =
            progress.ticketId === undefined
              ? undefined
              : await readSendTicket(deps.db, progress.ticketId);

          return ticket === undefined ? 'fail' : 'succeeded';
        },
      },
    },
  });

  return {
    definition,
    start: async (request) => {
      const parts = deps.readParts();

      const imp = await readImpByTarget(deps.db, request.target);

      if (imp === undefined) {
        throw buildNotFoundError('imp', formatImpTarget(request.target));
      }

      const host = await parts.signer.readIssuer(request.to);

      if (host === null) {
        throw new ImpdError('PRECONDITION_FAILED', {
          message: `${request.to} is not a trusted host here: run impz host trust with its key`,
        });
      }

      if (host.url === null) {
        throw new ImpdError('PRECONDITION_FAILED', {
          message: `${request.to} has no URL on record: run impz host untrust, then impz host trust with --url`,
        });
      }

      parts.requirePeerUrl(host.url);

      const requestId = Bun.randomUUIDv7();

      targets.set(requestId, request.target);

      try {
        const queued = await deps.findRunner().start(definition, {
          params: { requestId, impId: imp.id, issuer: request.to },
          principal: 'impd',
          targetId: imp.id,
          parentId: null,
          retryKey: null,
        });

        await deps.findRunner().run(queued.operationId);

        const operation = await readOperation(deps.db, queued.operationId);
        const progress = await readProgress(queued.operationId);

        if (operation?.state === 'succeeded' && progress.ticketId !== undefined) {
          getImpdLogger('move')
            .with({ imp: imp.name })
            .info('started a move over a set to {issuer}', { issuer: request.to });

          return { ticketId: progress.ticketId, phase: 'open' };
        }

        const failure = failures.get(requestId);

        if (failure !== undefined) {
          throw failure;
        }

        throw new Error(
          `the move of ${imp.name} did not start: ${operation?.error?.message ?? 'the operation did not end'}`,
        );
      } finally {
        failures.delete(requestId);
        targets.delete(requestId);
      }
    },
  };
}

function isOpen(state: OperationState): boolean {
  return state === 'queued' || state === 'running';
}

// a stopped imp as it is, and a running one stopped, which a lease can forbid
async function haltRunning(
  imps: Pick<Imps, 'haltImp' | 'requireUnleased'>,
  imp: LockedImp,
): Promise<LockedImp> {
  if (imp.state === 'stopped') {
    return imp;
  }

  await imps.requireUnleased(imp, false);

  return imps.haltImp(imp);
}

// A set carries the imp's disk and its header, and nothing of its checkpoints or leases, so the
// move says what stays behind.
async function logSkipped(
  deps: Pick<MoveHeaderDeps, 'db' | 'grants'>,
  imp: ImpRecord,
  nowMs: number,
): Promise<void> {
  const checkpoints = await listCheckpoints(deps.db, imp.id);
  const grants = await deps.grants.listGrantDetails({ kind: 'resolved', imp });
  const leases = await listLeases(deps.db, nowMs, [imp.id]);

  if (checkpoints.length > 0 || grants.length > 0 || leases.length > 0) {
    getImpdLogger('move')
      .with({ imp: imp.name })
      .warning(
        '{checkpoints} checkpoint(s), {grants} grant(s) and {leases} lease(s) do not travel in a move over a set',
        {
          checkpoints: checkpoints.length,
          grants: grants.length,
          leases: leases.length,
        },
      );
  }
}
