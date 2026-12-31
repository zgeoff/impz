import { callerContract } from '@impz/api';
import { ignoreRejection, toSettledResult } from '@zgeoff/std';
import type { Caller } from '../api/types';
import { withRefusal } from '../core/fits/with-refusal';
import { buildRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import type { OpenGuest } from '../core/uses/types';
import { hashSecret } from '../platform/secrets/hash-secret';
import { isSameDigest } from '../platform/secrets/is-same-digest';
import { mintOpaqueToken } from '../platform/secrets/mint-opaque-token';
import { parseOpaqueToken } from '../platform/secrets/parse-opaque-token';
import { toApiActor } from '../services/access/principal/to-api-actor';
import { toCallerError } from '../services/access/to-caller-error';
import { isAgentError } from '../vm/agent-client/is-agent-error';
import { sendFilesRemove, sendFilesWrite } from '../vm/agent-client/send-files-write';
import { buildGuestFailure } from '../vm/guest-channels/build-guest-failure';
import { createAckSender } from '../vm/guest-channels/create-ack-sender';
import { createAckWindow } from '../vm/guest-channels/create-ack-window';
import { findSignalNumber, getSignalName } from '../vm/guest-channels/get-signal-name';
import type { AgentDial } from '../vm/imps-contract/agent-dial';
import { requireFeature } from '../vm/sleep/require-feature';
import { createClientAccess } from './create-client-access';
import type { ClientCore, ClientParts } from './create-client-access';
import type { CommandDeps } from './create-parts';
import { makeDeclaredRefusal } from './make-declared-refusal';
import { makeGuestOpener } from './make-guest-opener';
import { makeOpenProgram } from './programs/make-open-program';
import type { ProgramParts } from './programs/types';
import { wireProgramOpener } from './programs/wire-program-opener';
import { withProgramOverrides } from './programs/with-program-overrides';
import { toAgentRefusal } from './to-agent-refusal';
import type { CommandDrivers } from './types';

interface CommandCore extends ClientCore, Pick<CommandDrivers, 'programRuntime' | 'agent'> {}

interface CommandParts extends ClientParts, ProgramParts {}

const toFileRefusal = makeDeclaredRefusal(callerContract.files.write['~orpc'].errorMap);

export function createCommandDeps(core: CommandCore, parts: CommandParts): CommandDeps {
  const db = core.db;
  const runtime = core.programRuntime;
  const now = parts.now;
  const openGuestProgram = withProgramOverrides(wireProgramOpener(db, parts, runtime), core.agent);

  const showError = (caller: Caller, error: unknown) =>
    toCallerError(error, { principal: caller.principal, nowMs: now() });

  const sendFile = <T>(guest: OpenGuest, send: (dial: AgentDial) => Promise<T>) =>
    sendFileRequest(() => {
      requireFeature(runtime.findPaths(guest.id), 'files');

      return send(guest.dial);
    });

  return {
    ...createClientAccess(core, parts),
    openProgram: (caller, ...opening) =>
      makeOpenProgram(openGuestProgram, (work) =>
        withRefusal(work, (failure) => showError(caller, toAgentRefusal(failure))),
      )(...opening),
    openGuest: makeGuestOpener({ runtime, now, toRefusal: toFileRefusal }),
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
