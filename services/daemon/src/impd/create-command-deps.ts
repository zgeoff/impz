import { callerContract } from '@impz/api';
import { ignoreRejection, toSettledResult } from '@zgeoff/std';
import type { AgentDial } from '../core/drivers/vm/types';
import { buildRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import type { OpenGuest } from '../core/uses/types';
import { createAckSender } from '../platform/process/create-ack-sender';
import { createAckWindow } from '../platform/process/create-ack-window';
import { findSignalNumber, getSignalName } from '../platform/process/get-signal-name';
import { hashSecret } from '../platform/secrets/hash-secret';
import { isSameDigest } from '../platform/secrets/is-same-digest';
import { mintOpaqueToken } from '../platform/secrets/mint-opaque-token';
import { parseOpaqueToken } from '../platform/secrets/parse-opaque-token';
import { toApiActor } from '../services/access/principal/to-api-actor';
import { buildGuestFailure } from '../vm/agent-client/build-guest-failure';
import { isAgentError } from '../vm/agent-client/is-agent-error';
import { sendFilesRemove, sendFilesWrite } from '../vm/agent-client/send-files-write';
import { requireFeature } from '../vm/sleep/require-feature';
import type { ClientCore } from './create-client-access';
import type { CommandDeps } from './create-guest-parts';
import type { ProgramAccess } from './create-program-access';
import { makeDeclaredRefusal } from './make-declared-refusal';
import { makeGuestOpener } from './make-guest-opener';
import type { CommandDrivers } from './types';

interface CommandCore extends Pick<ClientCore, 'db'>, Pick<CommandDrivers, 'programRuntime'> {}

const toFileRefusal = makeDeclaredRefusal(callerContract.files.write['~orpc'].errorMap);

export function createCommandDeps(core: CommandCore, clients: ProgramAccess): CommandDeps {
  const db = core.db;
  const runtime = core.programRuntime;
  const now = clients.nowMs;

  const sendFile = <T>(guest: OpenGuest, send: (dial: AgentDial) => Promise<T>) =>
    sendFileRequest(() => {
      requireFeature(runtime.findPaths(guest.id), 'files');

      return send(guest.dial);
    });

  return {
    readImp: clients.readImp,
    checkStoredImp: clients.checkStoredImp,
    access: clients.access,
    nowMs: now,
    openProgram: clients.openProgram,
    openGuest: makeGuestOpener({ openGuest: runtime.openGuest, now, toRefusal: toFileRefusal }),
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
