import { callerContract } from '@impz/api';
import { ignoreRejection, toSettledResult, toTagged } from '@zgeoff/std';
import type { Caller } from '../api/types';
import { withRefusal } from '../core/fits/with-refusal';
import type { openTableCore } from '../core/tables/open-table-core';
import { buildRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import type { ImpID } from '../core/tables/types';
import type { OpenGuest } from '../core/uses/types';
import type { CheckedTarget } from '../core/write-imp/ask';
import { toApiActor } from '../platform/caller/to-api-actor';
import type { ImpDatabase } from '../platform/db/open-database';
import { readImpByRef } from '../platform/db/read-imp-by-ref';
import { ImpdError } from '../platform/errors/impd-error';
import { hashSecret } from '../platform/secrets/hash-secret';
import { isSameDigest } from '../platform/secrets/is-same-digest';
import { mintOpaqueToken } from '../platform/secrets/mint-opaque-token';
import { parseOpaqueToken } from '../platform/secrets/parse-opaque-token';
import { toAuditedImp } from '../services/access/audit/api-audit';
import type { ApiAudit } from '../services/access/audit/api-audit';
import { createCallerChecks } from '../services/access/create-caller-checks';
import { toCallerError } from '../services/access/to-caller-error';
import { AgentError } from '../vm/agent-client/agent-connection';
import { isAgentError } from '../vm/agent-client/is-agent-error';
import { sendFilesRemove, sendFilesWrite } from '../vm/agent-client/send-files-write';
import { buildGuestFailure } from '../vm/guest-channels/build-guest-failure';
import { createAckSender } from '../vm/guest-channels/create-ack-sender';
import { createAckWindow } from '../vm/guest-channels/create-ack-window';
import { findSignalNumber, getSignalName } from '../vm/guest-channels/get-signal-name';
import type { AgentDial } from '../vm/imps-contract/agent-dial';
import { requireFeature } from '../vm/sleep/require-feature';
import type { CommandDeps } from './create-parts';
import type { PART_COLUMNS } from './generated-parts/part-columns';
import { makeDeclaredRefusal } from './make-declared-refusal';
import { makeOpenProgram } from './programs/make-open-program';
import type { Programs } from './programs/types';
import { wireProgramOpener } from './programs/wire-program-opener';
import { withProgramOverrides } from './programs/with-program-overrides';
import type { CommandDrivers } from './types';

interface CommandCore
  extends
    Pick<CommandDrivers, 'programRuntime' | 'agent'>,
    Pick<
      Awaited<ReturnType<typeof openTableCore<typeof PART_COLUMNS>>>,
      'imps' | 'readCredential' | 'transact'
    > {
  readonly db: ImpDatabase;
}

interface CommandParts {
  readonly programs: Pick<Programs, 'openProgram'>;
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly now: () => number;
}

const toFileRefusal = makeDeclaredRefusal(callerContract.files.write['~orpc'].errorMap);

export function createCommandDeps(core: CommandCore, parts: CommandParts): CommandDeps {
  const db = core.db;
  const runtime = core.programRuntime;
  const now = parts.now;

  const openGuestProgram = withProgramOverrides(
    wireProgramOpener(db, parts.programs, runtime),
    core.agent,
  );

  const showError = (caller: Caller, error: unknown) =>
    toCallerError(error, { principal: caller.principal, nowMs: now() });

  const sendFile = <T>(guest: OpenGuest, send: (dial: AgentDial) => Promise<T>) =>
    sendFileRequest(() => {
      requireFeature(runtime.findPaths(guest.id), 'files');

      return send(guest.dial);
    });

  return {
    readImp: async (ref) => {
      const imp = await readImpByRef(db, ref);

      return imp === undefined
        ? null
        : { id: toTagged<ImpID>(imp.id), name: imp.name, project: imp.project };
    },
    checkStoredImp: (id, by) =>
      core.transact(async (trx) => {
        const imp = await core.imps.readImp(id, trx);

        return imp === null
          ? buildRefused('NOT_FOUND', 'The imp no longer exists.', { kind: 'imp', name: id })
          : await by(trx, imp);
      }),
    access: {
      ...createCallerChecks({ readCredential: core.readCredential, now }),
      recordCall: (call) => {
        const refusal =
          call.refusedWith === null ? null : new ImpdError(call.refusedWith, { message: '' });

        parts.audit.record(
          {
            procedure: call.procedure,
            actor: call.caller.principal,
            imp: toAuditedImp(call.reference, call.imp ?? undefined),
            startedAt: call.startedAtMs,
          },
          refusal,
        );
      },
    },
    openProgram: (caller, ...opening) =>
      makeOpenProgram(openGuestProgram, (work) =>
        withRefusal(work, (failure) => showError(caller, toAgentRefusal(failure))),
      )(...opening),
    openGuest: async (caller, ask, how) => {
      const target: CheckedTarget = {
        kind: 'resolved',
        imp: { id: ask.id, name: ask.id, project: null },
        ...(ask.by !== 'impd' && { by: ask.by }),
      };

      const opened = await toSettledResult(
        runtime.openGuest(target, {
          countAs: how.countAs,
          mode: how.mode,
          ...(ask.signal !== undefined && { signal: ask.signal }),
        }),
      );

      if (opened.status === 'rejected') {
        return toFileRefusal(showError(caller, opened.reason));
      }

      const guest = opened.value;

      return { id: ask.id, dial: runtime.dial(guest.imp), end: guest.end };
    },
    writeFile: (guest, path, content) =>
      sendFile(guest, async (dial) => {
        await sendFilesWrite(dial, path, new TextEncoder().encode(content));

        return null;
      }),
    removeFile: (guest, path) => sendFile(guest, (dial) => sendFilesRemove(dial, path)),
    recordAgentExec: (exec) => {
      ignoreRejection(
        db.log.write(
          {
            ev: 'AgentExec',
            impId: exec.impID,
            name: exec.name,
            actor: toApiActor(exec.caller.principal.kind),
            actorName: exec.caller.principal.display,
            tty: exec.tty,
            command: exec.command,
          },
          now(),
        ),
        'the event log logs a failed write',
      );
    },
    nowMs: now,
    tickets: {
      mint: () => {
        const minted = mintOpaqueToken('');

        return { id: minted.id, text: minted.text, hash: hashSecret(minted.secret) };
      },
      parse: (text) => {
        const parsed = parseOpaqueToken('', text);

        return parsed === null ? null : { id: parsed.id, hash: hashSecret(parsed.secret) };
      },
      isSame: isSameDigest,
    },
    channels: {
      createAckSender,
      createAckWindow,
      findSignalNumber,
      getSignalName,
      buildGuestFailure,
    },
  };
}

async function sendFileRequest<T>(send: () => Promise<T>): Promise<T | Refused> {
  const sent = await toSettledResult(Promise.try(send));

  if (sent.status === 'fulfilled') {
    return sent.value;
  }

  const error = sent.reason;

  if (isAgentError(error, 'BAD_REQUEST', 'NO_SPACE')) {
    return buildRefused('BAD_REQUEST', error.detail);
  }

  if (isAgentError(error, 'AGENT_OUTDATED')) {
    return buildRefused('AGENT_OUTDATED', error.message);
  }

  throw error;
}

// The guest agent refuses a start with an error of its own.
function toAgentRefusal(error: unknown): unknown {
  return error instanceof AgentError
    ? new ImpdError(error.code, { message: error.detail, data: error.data })
    : error;
}
