import type { ApiPart } from '../../api/types';

interface HostFault {
  readonly id: string;
  readonly hasHostFaultHold: boolean;
}

interface HostFaultChange {
  readonly before: HostFault | null;
  readonly after: HostFault | null;
}

export interface HostFaultWarningsDeps {
  readonly imps: {
    readonly listImps: (which: 'all') => Promise<readonly HostFault[]>;
    readonly followImps: (which: 'all', listener: (change: HostFaultChange) => void) => () => void;
  };
  readonly stopping: AbortSignal;
}

interface HostFaultWarnings extends Required<Pick<ApiPart, 'listWarnings'>> {
  readonly afterImps: () => Promise<void>;
}

export function createHostFaultWarnings(deps: HostFaultWarningsDeps): HostFaultWarnings {
  const held = new Set<string>();

  return {
    afterImps: async () => {
      const changed = new Set<string>();

      let isFilled = false;

      const unfollow = deps.imps.followImps('all', (change) => {
        const id = change.after?.id ?? change.before?.id;

        if (id === undefined) {
          return;
        }

        if (!isFilled) {
          changed.add(id);
        }

        if (change.after?.hasHostFaultHold === true) {
          held.add(id);
        } else {
          held.delete(id);
        }
      });

      deps.stopping.addEventListener('abort', unfollow, { once: true });

      for (const imp of await deps.imps.listImps('all')) {
        // a change that arrived during the read is newer than what the read found
        if (imp.hasHostFaultHold && !changed.has(imp.id)) {
          held.add(imp.id);
        }
      }

      isFilled = true;

      changed.clear();
    },
    listWarnings: () => {
      if (held.size === 0) {
        return [];
      }

      const count = held.size === 1 ? '1 imp' : `${String(held.size)} imps`;

      return [
        {
          code: 'HOST_NEEDS_REBOOT',
          message: `The host's kernel failed under ${count}, which can't start until it reboots. Put the other imps to sleep, and reboot the host.`,
        },
      ];
    },
  };
}
