import { toTagged } from '@zgeoff/std';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import type { ClientOpening, CommandChannels, OpenForClient } from '../../features/commands/types';
import type { ExecStream } from '../../vm/agent-client/exec-stream';
import { buildGuestFailure } from '../../vm/guest-channels/build-guest-failure';
import { createAckSender } from '../../vm/guest-channels/create-ack-sender';
import { createAckWindow } from '../../vm/guest-channels/create-ack-window';
import { findSignalNumber, getSignalName } from '../../vm/guest-channels/get-signal-name';

interface StubClientOpener {
  readonly deps: { readonly open: OpenForClient; readonly channels: CommandChannels };
  readonly opens: readonly ClientOpening[];
}

// In place of the open that a socket calls: it gives the stream, the refusal or the failure it was
// given, or else the refusal that an attach to a stopped imp gets.
export function buildStubClientOpener(outcome?: ExecStream | Refused | Error): StubClientOpener {
  const opens: ClientOpening[] = [];

  return {
    opens,
    deps: {
      open: (opening) => {
        opens.push(opening);

        if (outcome instanceof Error) {
          return Promise.reject(outcome);
        }

        if (outcome === undefined) {
          return Promise.resolve(
            buildRefused(
              'INVALID_STATE',
              'cannot attach without a wake to an imp that is stopped (allowed: running)',
              { state: 'stopped', allowed: ['running'], coldBoots: [] },
            ),
          );
        }

        if (isRefused(outcome)) {
          return Promise.resolve(outcome);
        }

        return Promise.resolve({
          ...outcome,
          impID: toTagged<ImpID>(`imp-${opening.name}`),
          name: opening.name,
        });
      },
      channels: {
        createAckSender,
        createAckWindow,
        findSignalNumber,
        getSignalName,
        buildGuestFailure,
      },
    },
  };
}
