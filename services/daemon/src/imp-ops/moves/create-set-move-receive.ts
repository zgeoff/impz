import { defineOperation } from '@impz/durable';
import type { OperationDefinition, OperationRunner, ReconcilerDefinition } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import { isStagedFor } from '../../platform/db/is-staged-for';
import { writeMovedBoots } from '../../platform/db/list-cold-boots';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import {
  claimMoveTicketSet,
  readMoveTicket,
  readSetTicketText,
  removeMoveTickets,
  updateMoveTicket,
} from '../../platform/db/read-move-ticket';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import { readStagedImp } from '../../platform/db/read-staged-imp';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import { createPeerRepository } from '../artifact-sets/create-peer-repository';
import type { ArtifactSets } from '../artifact-sets/types';
import { askUntilAnswered } from './ask-until-answered';
import { callSender, resolveSenderTarget } from './call-sender';
import { commitReceivedImp } from './commit-received-imp';
import { createMoveReceiveReconciler } from './create-move-receive-reconciler';
import { createRoomHolds } from './create-room-holds';
import type { RoomHolds } from './create-room-holds';
import { createSetGrants } from './create-set-grants';
import { createStagedImp } from './create-staged-imp';
import { dropReceivedImp } from './drop-received-imp';
import type { MoveHeader } from './move-header';
import {
  MOVE_RECEIVE_KIND,
  MoveReceiveParamsSchema,
  readMayHaveAccepted,
  readMoveReceiveProgress,
} from './move-receive-progress';
import type { MoveReceiveParams, MoveReceiveProgress } from './move-receive-progress';
import { parseSetHeader } from './parse-set-header';
import { releaseFetchedSet } from './release-fetched-set';
import { releaseMoveRoom, releaseMoveRoomWithoutCopy } from './release-move-room';
import { removeReplayDisk } from './remove-replay-disk';
import { removeStagedImp } from './remove-staged-imp';
import { removeUnkeptSetGrants } from './remove-unkept-set-grants';
import { requireOfferedHistory } from './require-offered-history';
import { requireSetHeader } from './require-set-header';
import { resolveMoveFetchRequest } from './resolve-move-fetch-request';
import { runSetMoveReplay } from './run-set-move-replay';
import { runThroughSenderOutage } from './run-through-sender-outage';
import { toReplayHoldKey } from './to-replay-hold-key';
import type { SetMoveReceiveParts } from './types';
import { writeSetWarm } from './write-set-warm';

const SET_POLL_FIRST_MS = 250;
const SET_POLL_LONGEST_MS = 2000;
const RETRY_MS = 60_000;

// a sender's ticket lives 24 hours from its record, which comes before the first read
const SENDER_TICKET_TTL_MS = 24 * 60 * 60 * 1000;

interface SetMoveReceiveDeps {
  readonly db: ImpDatabase;
  readonly artifacts: Pick<ArtifactService, 'releaseArtifact' | 'holdArtifact' | 'createArtifact'>;
  readonly sets: Pick<ArtifactSets, 'fetchSet'>;
  readonly readParts: () => SetMoveReceiveParts;
}

export interface SetMoveReceive {
  readonly definition: OperationDefinition<MoveReceiveParams, ImpTransaction>;

  // starts the operation of a set ticket; a ticket that has one already keeps it
  readonly begin: (
    runner: Pick<OperationRunner<ImpTransaction>, 'start'>,
    ticketId: string,
  ) => Promise<void>;

  // starts the operation of each set ticket that has none, such as one that a restart found
  readonly reconciler: ReconcilerDefinition<ImpTransaction>;
}

// The receiver's side of a move over a set, one durable operation per ticket. Before its `accept`
// the operation may give up: a failure drops the copy and the ticket. From the `accept` on it never
// drops or runs the imp on its own judgement: it asks the sender for the outcome until it answers.
export function createSetMoveReceive(deps: Readonly<SetMoveReceiveDeps>): SetMoveReceive {
  const logger = getImpdLogger('move');
  const roomHolds: { current: RoomHolds | null } = { current: null };

  // the room of each move's data, held from its fetch through its imp's creation
  const readRoomHolds = (): RoomHolds => {
    roomHolds.current ??= createRoomHolds(deps.readParts().diskBudget);

    return roomHolds.current;
  };

  const requireRow = async (ticketId: string): Promise<MoveTicketRow> => {
    const row = await readMoveTicket(deps.db, ticketId);

    if (row === undefined) {
      throw new ImpdError('NOT_FOUND', {
        message: `the set ticket ${ticketId} is gone`,
      });
    }

    return row;
  };

  const buildAskDeps = (
    parts: SetMoveReceiveParts,
    row: MoveTicketRow,
    progress: MoveReceiveProgress,
    options: Readonly<{
      signal: AbortSignal;
      isMarked: () => boolean;
      mark: () => Promise<void>;
    }>,
  ) => ({
    call: (call: 'accept' | 'ask' | 'abort') =>
      callSender(deps.db, parts, { ticketId: row.id, call, beforeCall: options.mark }),
    wait: (durationMs: number) => parts.wait(durationMs, options.signal),
    isLapsed: () => parts.now() > progress.claimedAtMs + SENDER_TICKET_TTL_MS,
    imp: row.name,
    isUndoable: () => !options.isMarked(),
  });

  // Waits for the sender's word that the move is aborted: a lost reply keeps the copy until the
  // abort is repeated. A sender that cannot be dialed ends the wait, since no call reached it, and
  // the operation's cancel ends it with a throw, so the undo stays to be repeated.
  const abortAndWait = async (
    parts: SetMoveReceiveParts,
    row: MoveTicketRow,
    progress: MoveReceiveProgress,
    signal: AbortSignal,
  ): Promise<void> => {
    try {
      await askUntilAnswered(
        buildAskDeps(parts, row, progress, {
          signal,
          isMarked: () => false,
          mark: () => Promise.resolve(),
        }),
        'abort',
      );
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }

      logger.with({ imp: row.name }).warning('the abort could not be confirmed: {error}', {
        ticket: row.id,
        error: getErrorMessage(error),
      });
    }
  };

  // Logs why a step before the outcome failed, which the sender never hears: its abort carries
  // no reason
  const logFailure = async <T>(
    step: string,
    ticketId: string,
    run: () => Promise<T>,
  ): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      logger.warning('the move over a set {ticket} failed at its {step} step: {error}', {
        ticket: ticketId,
        step,
        error: getErrorMessage(error),
      });

      throw error;
    }
  };

  // tells the sender that the receiver gives up; the answer is a courtesy, since the sender never
  // moves without an accept
  const sendAbort = async (parts: SetMoveReceiveParts, row: MoveTicketRow): Promise<void> => {
    try {
      const result = await callSender(deps.db, parts, { ticketId: row.id, call: 'abort' });

      logger.with({ imp: row.name }).info('gave up the move; the sender answered {answer}', {
        answer: result === null ? 'nothing' : JSON.stringify(result),
      });
    } catch (error) {
      logger.with({ imp: row.name }).warning('the abort call failed: {error}', {
        error: getErrorMessage(error),
      });
    }
  };

  // Runs a step that has no end but an outcome: a failure waits and tries again, and only the
  // operation's own abort ends it.
  const retry = async (
    parts: SetMoveReceiveParts,
    signal: AbortSignal,
    run: () => Promise<void>,
  ): Promise<void> => {
    for (;;) {
      try {
        await run();

        return;
      } catch (error) {
        if (signal.aborted) {
          throw error;
        }

        logger.warning('a step of a move over a set will retry: {error}', {
          error: getErrorMessage(error),
        });

        await parts.wait(RETRY_MS, signal);
      }
    }
  };

  const waitForSet = async (
    parts: SetMoveReceiveParts,
    ticketId: string,
    signal: AbortSignal,
  ): Promise<number> => {
    for (let attempt = 0; ; attempt += 1) {
      const row = await requireRow(ticketId);

      if (row.stream_used_at !== null) {
        return row.stream_used_at;
      }

      const target = await resolveSenderTarget(parts, row);
      const text = await readSetTicketText(deps.db, row.id);

      if (target !== null && text !== undefined) {
        const repository = createPeerRepository(parts.peer, {
          resolve: () => Promise.resolve({ url: target.url, issuer: target.issuer, ticket: text }),
        });

        const index = await repository.readIndex(`move/${row.id}`, signal).catch(() => {});

        const claimedAtMs =
          index === undefined ? undefined : await claimMoveTicketSet(deps.db, row.id, parts.now());

        if (claimedAtMs !== undefined) {
          return claimedAtMs;
        }
      }

      if (parts.now() > row.stream_by) {
        throw new ImpdError('GONE', {
          message: `the sender never published the set for ${row.name}`,
        });
      }

      await parts.wait(Math.min(SET_POLL_FIRST_MS * 2 ** attempt, SET_POLL_LONGEST_MS), signal);
    }
  };

  const definition = defineOperation<MoveReceiveParams, ImpTransaction>({
    kind: MOVE_RECEIVE_KIND,
    isRecoveryDeferred: true,
    parseParams: (value) => MoveReceiveParamsSchema.parse(value),
    steps: {
      // Waits for the sender to publish the set, and marks the ticket read on the first good read
      // of its index, so a set that never appears lapses with the ticket.
      claim: {
        onRestart: 'rerun',
        run: (ctx) =>
          logFailure('claim', ctx.params.ticketId, async () => {
            const progress = await readMoveReceiveProgress(deps.db, ctx.operationId);
            const claimedAtMs = await waitForSet(deps.readParts(), ctx.params.ticketId, ctx.signal);

            return { result: { ...progress, claimedAtMs } };
          }),

        // the last undo: before an accept the ticket has no more use
        undo: async (ctx) => {
          const mayHaveAccepted = await readMayHaveAccepted(deps.db, ctx.operationId);
          const row = await readMoveTicket(deps.db, ctx.params.ticketId);

          releaseMoveRoom(readRoomHolds(), ctx.params.ticketId);

          if (!mayHaveAccepted && row !== undefined) {
            await sendAbort(deps.readParts(), row);
            await removeMoveTickets(deps.db, row.id, null);
          }
        },
      },

      fetch: {
        onRestart: 'rerun',
        run: (ctx) =>
          logFailure('fetch', ctx.params.ticketId, async () => {
            const parts = deps.readParts();

            const progress = await readMoveReceiveProgress(deps.db, ctx.operationId);
            const row = await requireRow(ctx.params.ticketId);
            const target = await resolveSenderTarget(parts, row);

            if (target === null) {
              throw new ImpdError('PRECONDITION_FAILED', {
                message: `${row.peer_issuer ?? 'the sender'} is not a trusted host here any more`,
              });
            }

            await ctx.writeUndo({});

            const indexDigest = await runThroughSenderOutage({ parts }, row, ctx.signal, () =>
              requireOfferedHistory({ db: deps.db, parts }, row, target, ctx.signal),
            );

            // The disk's room holds from here to the imp's creation, which clones the staged disk.
            // The checkpoints' room, twice their deltas, holds through their replay.
            const historyBytes = row.checkpoint_bytes;

            await readRoomHolds().reserve(row.id, row.bytes - 2 * historyBytes);
            await readRoomHolds().reserve(toReplayHoldKey(row.id), 2 * historyBytes);

            logger.with({ imp: row.name }).info('fetching set move/{ticketId} as {format}', {
              ticketId: row.id,
              format: row.format,
            });

            const request = resolveMoveFetchRequest(row, target, indexDigest);

            const fetched = await runThroughSenderOutage({ parts }, row, ctx.signal, () =>
              deps.sets.fetchSet(request),
            );

            return {
              result: {
                ...progress,
                artifactIds: fetched.artifacts.map((artifact) => artifact.id),
                annotations: { ...fetched.annotations },
              },
            };
          }),

        undo: async (ctx) => {
          const mayHaveAccepted = await readMayHaveAccepted(deps.db, ctx.operationId);

          if (!mayHaveAccepted) {
            const row = await readMoveTicket(deps.db, ctx.params.ticketId);

            // a held copy and its room stay until the sender answers that the move is aborted; with
            // no copy, the room goes now, as the wait never ends for a sender that stays down
            await releaseMoveRoomWithoutCopy(deps.db, readRoomHolds(), ctx.params.ticketId);

            if (row !== undefined) {
              const progress = await readMoveReceiveProgress(deps.db, ctx.operationId);

              await abortAndWait(deps.readParts(), row, progress, ctx.signal);
            }
          }

          releaseMoveRoom(readRoomHolds(), ctx.params.ticketId);

          if (!mayHaveAccepted) {
            await releaseFetchedSet(deps, ctx.params.ticketId);
          }
        },
      },

      // A header that fails a check fails the step; the fetch's undo then aborts before it drops
      check: {
        onRestart: 'rerun',
        run: (ctx) =>
          logFailure('check', ctx.params.ticketId, async () => {
            const parts = deps.readParts();

            const progress = await readMoveReceiveProgress(deps.db, ctx.operationId);
            const row = await requireRow(ctx.params.ticketId);

            await requireSetHeader({ db: deps.db, parts }, row, progress);

            return { result: progress };
          }),
      },

      // The imp row records the ticket in the insert that creates it, so a rerun after a restart
      // finds its own row: a finished one is kept, and a partial one is removed and made again.
      create: {
        onRestart: 'rerun',
        run: (ctx) =>
          logFailure('create', ctx.params.ticketId, async () => {
            const parts = deps.readParts();

            const progress = await readMoveReceiveProgress(deps.db, ctx.operationId);
            const row = await requireRow(ctx.params.ticketId);
            const own = await readStagedImp(deps.db, row.id);

            if (own?.state !== 'stopped') {
              if (own !== undefined) {
                await parts.imps.destroyStagedImp(own.id, row.id);
              }

              await createStagedImp({ db: deps.db, parts, holds: readRoomHolds() }, row, {
                progress,
                writeUndo: () => ctx.writeUndo({}),
              });
            }

            await writeSetWarm({ db: deps.db, artifacts: deps.artifacts, parts }, row, progress);

            const header = requireParsedHeader(progress, row);

            // each grant write replaces the one before it, so a rerun that finds its imp kept
            // restores the same grants again
            await createSetGrants({ db: deps.db, grants: parts.grants }, header, row.peer_issuer);
            await updateMoveTicket(deps.db, row.id, { imp_id: header.imp.id });
            await writeMovedBoots(deps.db, header.imp.id, header.imp.coldBoots, parts.now());

            return { result: progress };
          }),

        undo: async (ctx) => {
          const mayHaveAccepted = await readMayHaveAccepted(deps.db, ctx.operationId);
          const row = await readMoveTicket(deps.db, ctx.params.ticketId);
          const own = await readStagedImp(deps.db, ctx.params.ticketId);

          if (!mayHaveAccepted && row !== undefined && own !== undefined) {
            await removeStagedImp(deps.readParts(), {
              id: own.id,
              name: row.name,
              ticketId: row.id,
            });
          }
        },
      },

      // A failure leaves the staged imp to the create's undo, which destroys it with what the
      // replay made of its checkpoints. The replay's undo removes its working disk.
      replay: {
        onRestart: 'rerun',
        run: (ctx) =>
          logFailure('replay', ctx.params.ticketId, async () => {
            const progress = await readMoveReceiveProgress(deps.db, ctx.operationId);
            const row = await requireRow(ctx.params.ticketId);

            const header = requireParsedHeader(progress, row);

            await ctx.writeUndo({});

            await runSetMoveReplay(
              {
                db: deps.db,
                artifacts: deps.artifacts,
                parts: deps.readParts(),
                holds: readRoomHolds(),
              },
              row,
              { progress, header },
            );

            // the imp holds the disk and its checkpoints now, so the fetch's holds can go
            await releaseFetchedSet(deps, row.id);

            return { result: progress };
          }),

        undo: (ctx) => removeReplayDisk(deps.readParts().storage, ctx.params.ticketId),
      },

      // From here the receiver acts only on the sender's answer. The undo record, written before
      // the first call, marks that a call may have reached the sender.
      accept: {
        onRestart: 'rerun',
        run: (ctx) =>
          logFailure('accept', ctx.params.ticketId, async () => {
            const parts = deps.readParts();

            const progress = await readMoveReceiveProgress(deps.db, ctx.operationId);

            const isResumed = ctx.undoRecord !== undefined && ctx.undoRecord !== null;
            const marked = { isMarked: isResumed };

            const row = await requireRow(ctx.params.ticketId);

            // the sender gives up its imp on the accept, so the ticket's own copy is there first
            if (!isResumed && (await readStagedImp(deps.db, row.id)) === undefined) {
              throw new Error(`the ticket ${row.id} has no staged imp to accept`);
            }

            const first = isResumed ? 'ask' : 'accept';

            // The record that a call may have reached the sender is written once the sender is known
            // to be dialable, just before the first call, so a sender this host no longer trusts
            // still lets the step fail and undo.
            const outcome = await askUntilAnswered(
              buildAskDeps(parts, row, progress, {
                signal: ctx.signal,
                isMarked: () => marked.isMarked,
                mark: async () => {
                  if (!marked.isMarked) {
                    await ctx.writeUndo({ sent: true });

                    marked.isMarked = true;
                  }
                },
              }),
              first,
            );

            return { result: { ...progress, outcome } };
          }),

        // nothing to undo; the record stops the earlier undos
        undo: () => Promise.resolve(),
      },

      // Commits the imp on `moved`, and drops it and its artifacts on `aborted`
      settle: {
        onRestart: 'rerun',
        run: async (ctx) => {
          const parts = deps.readParts();

          const progress = await readMoveReceiveProgress(deps.db, ctx.operationId);
          const row = await requireRow(ctx.params.ticketId);

          const received = row.imp_id === null ? undefined : await readImpById(deps.db, row.imp_id);

          // only a bug stages another ticket's copy under this ticket's imp ID, so the step fails
          // here instead of retrying a commit or a drop that can never succeed
          invariant(
            received?.moveState !== 'receiving' || isStagedFor(received, row.id),
            `the received imp of ticket ${row.id} is the staged copy of another ticket`,
          );

          const settling = { db: deps.db, artifacts: deps.artifacts, parts };
          const settleReceived = progress.outcome === 'moved' ? commitReceivedImp : dropReceivedImp;

          await retry(parts, ctx.signal, async () => {
            // the owner may take back the sender's --grants at any time before the commit, so each
            // try reads the opt-in again while the imp is still staged
            if (progress.outcome === 'moved' && received?.moveState === 'receiving') {
              await removeUnkeptSetGrants(deps.db, received, row.peer_issuer);
            }

            await settleReceived(settling, row);
          });

          return { result: progress };
        },
      },

      // Tells the sender to remove its copy, and removes the ticket
      done: {
        onRestart: 'rerun',
        run: async (ctx) => {
          const parts = deps.readParts();

          const progress = await readMoveReceiveProgress(deps.db, ctx.operationId);

          if (progress.outcome === 'moved') {
            await retry(parts, ctx.signal, async () => {
              const result = await callSender(deps.db, parts, {
                ticketId: ctx.params.ticketId,
                call: 'done',
              });

              const isRemoved =
                result?.kind === 'answered' ||
                (result?.kind === 'refused' && result.isNoSuchTicket);

              if (!isRemoved) {
                throw new Error('the sender has not answered the done');
              }
            });
          }

          await removeMoveTickets(deps.db, ctx.params.ticketId, null);

          return { result: progress };
        },
      },
    },
  });

  const begin: SetMoveReceive['begin'] = async (runner, ticketId) => {
    await runner.start(definition, {
      params: { ticketId },
      principal: 'impd',
      targetId: null,
      parentId: null,
      retryKey: `move-receive/${ticketId}`,
    });
  };

  return {
    definition,
    begin,
    reconciler: createMoveReceiveReconciler({ db: deps.db, begin }),
  };
}

// the header of the fetched set, which the check step has passed already
function requireParsedHeader(
  progress: Readonly<MoveReceiveProgress>,
  row: Readonly<MoveTicketRow>,
): MoveHeader {
  const parsed = parseSetHeader(progress.annotations, row.warm !== null);

  invariant('header' in parsed, 'a checked set has a header');

  return parsed.header;
}
