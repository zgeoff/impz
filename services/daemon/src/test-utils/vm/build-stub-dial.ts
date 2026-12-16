import { PassThrough } from 'node:stream';
import type { AgentDial } from '../../vm/imps-contract/agent-dial';

// A dial that needs no guest: it connects to a stream that nothing answers, or fails as a dial to
// a VM that is gone does.
export function buildStubDial(outcome: 'reachable' | 'gone'): AgentDial {
  return {
    connect: () =>
      outcome === 'reachable'
        ? Promise.resolve(new PassThrough())
        : Promise.reject(new Error('ENOENT: no such file or directory')),
  };
}
