import { formatImpRef } from '@impz/api';
import type { MoveOpenReply, WarmHost } from '@impz/api';
import { defineOperation, readOperation } from '@impz/durable';
import type { OperationDefinition, OperationRunner } from '@impz/durable';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import * as z from 'zod';
import { MOVE_HEADER_ANNOTATION } from '../../features/moves/move-header';
import type { Imps } from '../../imps/imps/imp-service';
import { readImpById, writeImpMove } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { pickCopyExposure } from '../../platform/db/pick-copy-exposure';
import { formatImpTarget, readImpByTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { readOpenSendTicket, readSendTicket } from '../../platform/db/read-send-ticket';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import {
  buildInvalidStateError,
  buildNotFoundError,
} from '../../platform/errors/build-not-found-error';
import { buildPublicError } from '../../platform/errors/build-public-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { SleepMemory } from '../../vm/sleep/types';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { ArtifactSets } from '../artifact-sets/types';
import type { ImpOpsConfig } from '../imp-ops-config';
import { buildHistoryName } from './build-history-name';
import { buildMoveOpenRequest } from './build-move-open-request';
import type { PeerRanges } from './build-peer-ranges';
import { countDataBytes } from './count-data-bytes';
import type { SendTickets } from './create-send-tickets';
import { encodeMoveHeader } from './encode-move-header';
import { haltRunning } from './halt-running';
import { holdCheckpointHistory } from './hold-checkpoint-history';
import { holdSetWarm } from './hold-set-warm';
import { isSameCheckpointList } from './is-same-checkpoint-list';
import { logSkipped } from './log-skipped';
import type { MarkUndo } from './mark-undo-schema';
import { MOVE_START_KIND } from './move-start-kind';
import { openMoveOnPeer } from './open-move-on-peer';
import type { PeerSigner } from './peer-signer';
import type { MoveHeaderDeps } from './read-move-header';
import { readSetMoveHeader } from './read-set-move-header';
import { readSetMoveStartProgress } from './read-set-move-start-progress';
import { readSetWarmPlan } from './read-set-warm-plan';
import { releaseMoveSet } from './release-move-set';
import { removeCheckpointHistory } from './remove-checkpoint-history';
import { removeStartMark } from './remove-start-mark';
import { requireCarriedCheckpoints } from './require-carried-checkpoints';
import { requireFreshMoveTicket } from './require-fresh-move-ticket';
import { requireNoOtherMove } from './require-no-other-move';
import { requireNoOtherStart } from './require-no-other-start';
import { roundToBlocks } from './round-to-blocks';
import type { PeerDeps } from './send-to-peer';
import { settleMoveOperations } from './settle-move-operations';
import { toResult } from './to-result';
import { writeEarlyHistory } from './write-early-history';
import { writeMarkedHistory } from './write-marked-history';
import { writeMoveStreamDigest } from './write-move-stream-digest';

// A start whose ticket could not be recorded this long before the receiver's first-read deadline
// is undone: the receiver may be out of time before the sender is ready.
const RECORD_MARGIN_MS = 10 * 60 * 1000;

const StartParamsSchema = z.object({
  requestId: z.string(),
  impId: z.string(),
  issuer: z.string(),
});

type StartParams = z.infer<typeof StartParamsSchema>;

// the parts that only the composition root can reach, which are attached once impd has built them
export interface SetMoveStartParts {
  readonly imps: Pick<Imps, 'withImp' | 'haltImp' | 'readMoveOmissions' | 'requireMovable'>;
  readonly signer: Pick<PeerSigner, 'readIssuer'>;
  readonly peer: PeerDeps;
  readonly ranges: Pick<PeerRanges, 'isAllowed'>;
  readonly requirePeerUrl: (url: string) => string;
  readonly grants: MoveHeaderDeps['grants'];
  readonly egress: MoveHeaderDeps['egress'];
  readonly record: SendTickets['recordHash'];

  // what a sleeping imp's move over a set needs of this host
  readonly config: Pick<ImpOpsConfig, 'subnet'>;
  readonly dataDir: string;
  readonly sleepMemory: Pick<SleepMemory, 'read'>;
  readonly readWarmHost: () => WarmHost;
  readonly readTapMac?: (tap: string) => string | null;
  readonly readNetnsTapMac: (netns: string, tap: string) => Promise<string | null>;
  readonly now: () => number;
}

interface SetMoveStartDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<
    StorageBackend,
    'resolveImpPaths' | 'streams' | 'openMoveSource' | 'writeArtifactTree' | 'removeArtifact'
  >;
  readonly artifacts: Pick<
    ArtifactService,
    'createArtifact' | 'holdArtifact' | 'releaseArtifact' | 'waitForSeals' | 'commitStaged'
  >;
  readonly sets: Pick<ArtifactSets, 'publishSet' | 'releaseSet'>;
  readonly diskBudget: Pick<DiskBudget, 'withGrowingRoom'>;

  // the most checkpoints that a move carries
  readonly maxCheckpoints: number;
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

  // The caller's authority for the mark's lock. The mark step never runs again after a restart, so
  // the authority needs no record.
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

  // the ticket is the move's own once recorded, so an undo leaves everything as it is
  const readHasSendTicket = async (impId: string): Promise<boolean> => {
    const ticket = await readOpenSendTicket(deps.db, impId);

    return ticket !== undefined;
  };

  const settleOperations = (holder: string): Promise<void> =>
    settleMoveOperations({ db: deps.db, findRunner: deps.findRunner }, holder);

  const definition = defineOperation<StartParams, ImpTransaction>({
    kind: MOVE_START_KIND,
    isRecoveryDeferred: true,
    parseParams: (value) => StartParamsSchema.parse(value),
    steps: {
      // Writes the checkpoints' history while the imp runs, so the diff never holds it stopped.
      // Then marks and stops the imp, before the receiver hears of the move: from here no other
      // start, stream, sleep or checkpoint call takes the imp.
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

            // a later start that wrote its history beside this one would refuse this one's mark
            await requireNoOtherStart(deps.db, existing, ctx.operationId);

            // the undo is on record before the history's staging, so a cut drops it
            await ctx.writeUndo({ isBeforeMark: true } satisfies MarkUndo);

            const outcome = await writeEarlyHistory(deps, {
              operationId: ctx.operationId,
              signal: ctx.signal,
              impId: ctx.params.impId,
              maxCheckpoints: deps.maxCheckpoints,
            });

            const early = match(outcome)
              .with({ kind: 'written' }, (written) => written.early)
              .with({ kind: 'discarded' }, () => null)
              .with({ kind: 'refused' }, (refused) => {
                throw refused.error;
              })
              .exhaustive();

            const sizes = await parts.imps.withImp(authorized, async (imp) => {
              if (pickCopyExposure('same', imp.publicAuth !== null).kind === 'refuse') {
                throw buildPublicError(formatImpRef(imp));
              }

              await requireNoOtherMove(deps.db, imp, ctx.operationId);

              if (imp.state !== 'running' && imp.state !== 'stopped' && imp.state !== 'sleeping') {
                throw buildInvalidStateError(imp.state, ['running', 'stopped', 'sleeping'], 'move');
              }

              // a checkpoint call takes this lock, so the list stays as read here
              const ids = await requireCarriedCheckpoints(deps.db, imp.id, deps.maxCheckpoints);

              const isHistoryCurrent =
                early !== null && isSameCheckpointList(early.checkpointIds, ids);

              // a sleeping imp moves with its memory, so its plan is read before anything changes
              const warm =
                imp.state === 'sleeping'
                  ? await readSetWarmPlan({ ...parts, db: deps.db }, imp)
                  : undefined;

              // the undo is on record before the mark, so a restart between them is undone
              await ctx.writeUndo({} satisfies MarkUndo);

              await withImpTransaction(deps.db, (trx, at) =>
                writeImpMove(trx, at, imp.id, 'sending'),
              );

              await parts.imps.requireMovable(imp.id);

              const stopped = await haltRunning(parts.imps, imp, ctx.operationId);

              // The move transfers the disk's data blocks alone, and the disk's length bounds what
              // the receiver accepts of the set; the memory adds its own. The receiver's room
              // counts a disk's short last block as whole, as it counts the memory's.
              const disk = await countDataBytes(deps.storage.resolveImpPaths(stopped.id).disk);

              return {
                ...(early !== null && { early }),
                isHistoryCurrent,
                bytes:
                  roundToBlocks(disk) +
                  (warm === undefined
                    ? 0
                    : roundToBlocks(warm.vmstateBytes) + roundToBlocks(warm.memDataBytes)),
                diskBytes: stopped.diskBytes,
                ...(warm !== undefined && { warm }),
              };
            });

            return toResult(sizes);
          }),

        undo: (ctx) => removeStartMark(deps, { ...ctx, impId: ctx.params.impId }),
      },

      // Seals the memory before the open, since the receiver's first-read deadline runs from its
      // open, and writes the checkpoints' history again when they changed while the mark wrote it.
      // A host that sends streams estimates one here.
      seal: {
        onRestart: 'fail',
        run: (ctx) =>
          guard(ctx.params.requestId, async () => {
            const progress = await readSetMoveStartProgress(deps.db, ctx.operationId);

            // the undo record is on record before the history's staging, so a cut drops it
            await ctx.writeUndo({});

            if (progress.warm !== undefined) {
              await deps.artifacts.waitForSeals([progress.warm.sleepArtifactId], ctx.signal);
            }

            const history =
              progress.isHistoryCurrent === true
                ? progress.early?.history
                : await writeMarkedHistory(deps, {
                    operationId: ctx.operationId,
                    signal: ctx.signal,
                    impId: ctx.params.impId,
                  });

            const estimate = await deps.storage.streams?.estimateDisk(ctx.params.impId);

            return toResult({
              ...progress,
              ...(history !== undefined && { history }),
              ...(estimate !== undefined && { streamEstimateBytes: estimate }),
            });
          }),

        undo: async (ctx) => {
          const isTicketed = await readHasSendTicket(ctx.params.impId);

          if (!isTicketed) {
            await removeCheckpointHistory(deps, {
              operationId: ctx.operationId,
              name: buildHistoryName(ctx.operationId, 'seal'),
            });
          }
        },
      },

      // The receiver's ticket outlives a failed start by its first-read deadline and then expires.
      open: {
        onRestart: 'fail',
        run: (ctx) =>
          guard(ctx.params.requestId, async () => {
            const parts = deps.readParts();

            const progress = await readSetMoveStartProgress(deps.db, ctx.operationId);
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

            const request = buildMoveOpenRequest(imp, {
              ...progress,
              bytes: progress.bytes,
              diskBytes: progress.diskBytes,
            });

            const reply: MoveOpenReply = await openMoveOnPeer(
              { ...parts.peer, ranges: parts.ranges },
              { issuer: host.issuer, url: host.url },
              request,
            );

            const ticket = await requireFreshMoveTicket(deps.db, host.issuer, reply.ticket);

            return toResult({
              ...progress,
              ticketId: ticket.id,
              secretSha256: ticket.secretSha256,
              firstReadByMs: reply.firstReadByMs,
              needsSystemDrive: reply.needsSystemDrive,
              format: reply.format,
              ...(reply.format === 'zfs-stream' && { streamBytes: request.streamBytes }),
            });
          }),
      },

      capture: {
        onRestart: 'fail',
        run: (ctx) =>
          guard(ctx.params.requestId, async () => {
            const progress = await readSetMoveStartProgress(deps.db, ctx.operationId);

            if (progress.ticketId === undefined) {
              throw new Error('the capture ran before the receiver opened a ticket');
            }

            // the undo is on record before the artifact exists, so a restart in between releases it
            await ctx.writeUndo({});

            const parts = deps.readParts();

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

            const holder = `set:move/${progress.ticketId}` as const;

            // the set's holder keeps the history from here, as it keeps the disk
            if (progress.history !== undefined) {
              await holdCheckpointHistory(deps.artifacts, {
                artifactId: progress.history.artifactId,
                holder,
                operationId: ctx.operationId,
              });
            }

            // the memory of a sleeping imp is its own artifact, which the set holds as it is
            const drive =
              progress.warm === undefined
                ? undefined
                : await holdSetWarm(deps.artifacts, {
                    holder,
                    dataDir: parts.dataDir,
                    sleepArtifactId: progress.warm.sleepArtifactId,
                    driveSha256: progress.warm.systemDrive.sha256,
                    isDriveNeeded: progress.needsSystemDrive === true,
                  });

            if (progress.format === 'zfs-stream') {
              invariant(progress.streamBytes !== undefined, 'the open recorded the stream bound');

              await writeMoveStreamDigest(deps, created.artifact, progress.streamBytes, ctx.signal);
            }

            return toResult({
              ...progress,
              artifactId: created.artifact.id,
              ...(drive !== undefined && { driveArtifactId: drive }),
            });
          }),

        undo: async (ctx) => {
          const progress = await readSetMoveStartProgress(deps.db, ctx.operationId);
          const isTicketed = await readHasSendTicket(ctx.params.impId);

          if (progress.ticketId !== undefined && !isTicketed) {
            await releaseMoveSet(deps, progress.ticketId);
          }
        },
      },

      publish: {
        onRestart: 'fail',
        run: (ctx) =>
          guard(ctx.params.requestId, async () => {
            const progress = await readSetMoveStartProgress(deps.db, ctx.operationId);

            if (progress.ticketId === undefined || progress.artifactId === undefined) {
              throw new Error('the publish ran before the disk was captured');
            }

            await ctx.writeUndo({});

            const imp = await readImpById(deps.db, ctx.params.impId);

            if (imp === undefined) {
              throw buildNotFoundError('imp', ctx.params.impId);
            }

            const parts = deps.readParts();

            const reports = await parts.imps.readMoveOmissions(imp.id);

            logSkipped(imp, reports);

            const header = await readSetMoveHeader(deps, parts, imp, progress);

            await deps.sets.publishSet({
              name: `move/${progress.ticketId}`,
              repository: 'peer',
              artifactIds: [
                progress.artifactId,
                ...(progress.warm === undefined ? [] : [progress.warm.sleepArtifactId]),
                ...(progress.driveArtifactId === undefined ? [] : [progress.driveArtifactId]),
                ...(progress.history === undefined ? [] : [progress.history.artifactId]),
              ],
              holder: `set:move/${progress.ticketId}`,
              annotations: { [MOVE_HEADER_ANNOTATION]: JSON.stringify(encodeMoveHeader(header)) },
              streamIds: progress.format === 'zfs-stream' ? [progress.artifactId] : [],
            });

            return {};
          }),

        undo: async (ctx) => {
          const progress = await readSetMoveStartProgress(deps.db, ctx.operationId);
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

            const progress = await readSetMoveStartProgress(deps.db, ctx.operationId);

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
          const progress = await readSetMoveStartProgress(deps.db, ctx.operationId);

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
          message: `${request.to} is not a trusted host here: run impz hosts trust with its key`,
        });
      }

      if (host.url === null) {
        throw new ImpdError('PRECONDITION_FAILED', {
          message: `${request.to} has no URL on record: run impz hosts untrust, then impz hosts trust with --url`,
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
        const progress = await readSetMoveStartProgress(deps.db, queued.operationId);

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
