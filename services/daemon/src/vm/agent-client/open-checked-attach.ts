import { toSettledResult } from '@zgeoff/std';
import type { AgentDial } from '../imps-contract/agent-dial';
import { openAttachStream, openCheckedAttachStream, openTapStream } from './exec-stream';
import type { ConnectedExecStream } from './exec-stream';
import { isAgentError } from './is-agent-error';
import type { StreamOptions } from './open-agent-stream';
import type { CheckedAttach, StreamGuest } from './types';
import { withColdBoots } from './with-cold-boots';

// Attaches to one run of a session. Null when the guest runs another one by then.
export async function openCheckedAttach(
  guest: StreamGuest,
  attach: CheckedAttach,
  options: StreamOptions,
): Promise<ConnectedExecStream | null> {
  // The guest replaces its viewer before STARTED, so all database reads finish first.
  const coldBoots = await options.readColdBoots(guest.id);

  const stream = await withColdBoots(openRun(guest.dial, attach, options.signal), () =>
    Promise.resolve(coldBoots),
  );

  const output = stream?.output;

  if (output?.continuity === 'offsets' && output.executionGeneration === attach.generation) {
    return stream;
  }

  stream?.close();

  return null;
}

async function openRun(
  dial: AgentDial,
  attach: CheckedAttach,
  signal: AbortSignal | undefined,
): Promise<ConnectedExecStream | null> {
  const request = attach.request;
  const generation = attach.generation;

  const checked = await toSettledResult(openCheckedAttachStream(dial, request, generation, signal));

  if (checked.status === 'fulfilled') {
    return checked.value;
  }

  if (isAgentError(checked.reason, 'SESSION_CHANGED')) {
    return null;
  }

  if (!isAgentError(checked.reason, 'UNKNOWN_OP')) {
    throw checked.reason;
  }

  if (generation === null) {
    // A tap carries the same recovery data as an attach and leaves terminal control alone.
    const probe = await toSettledResult(
      openTapStream(dial, request.session, undefined, { signal }),
    );

    if (probe.status === 'fulfilled') {
      probe.value.close();

      return null;
    }

    if (isAgentError(probe.reason, 'BAD_REQUEST')) {
      return null;
    }

    if (!isAgentError(probe.reason, 'AGENT_OUTDATED')) {
      throw probe.reason;
    }
  }

  return openAttachStream(dial, request, undefined, signal);
}
