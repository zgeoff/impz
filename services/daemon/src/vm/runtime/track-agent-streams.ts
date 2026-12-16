import type { Duplex } from 'node:stream';

interface AgentStreams {
  readonly add: (vmId: string, stream: Duplex) => void;
  readonly close: (vmId: string) => void;
}

// Keeps the connections impd holds to each VM's guest agent, until they close, so a caller can end
// them all at once.
export function trackAgentStreams(): AgentStreams {
  const open = new Map<string, Set<Duplex>>();

  return {
    add: (vmId, stream) => {
      const streams = open.get(vmId) ?? new Set<Duplex>();

      streams.add(stream);
      open.set(vmId, streams);

      stream.once('close', () => {
        streams.delete(stream);

        if (streams.size === 0 && open.get(vmId) === streams) {
          open.delete(vmId);
        }
      });
    },
    close: (vmId) => {
      for (const stream of open.get(vmId) ?? []) {
        stream.destroy();
      }
    },
  };
}
