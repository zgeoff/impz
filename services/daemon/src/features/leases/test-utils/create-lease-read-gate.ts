import type { startTestImpd } from '@impz/testing/stand-in/start-test-impd';

export function createLeaseReadGate() {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const gate = { armed: false, reads: 0, queries: new Set<unknown>() };

  const plugin: Parameters<Awaited<ReturnType<typeof startTestImpd>>['db']['withPlugin']>[0] = {
    transformQuery: (args) => {
      if (
        args.node.kind === 'SelectQueryNode' &&
        JSON.stringify(args.node).includes('"imp_leases"')
      ) {
        gate.reads += 1;

        if (gate.armed) {
          gate.armed = false;

          gate.queries.add(args.queryId);
        }
      }

      return args.node;
    },
    transformResult: async (args) => {
      if (gate.queries.has(args.queryId)) {
        reached.resolve();

        await release.promise;
      }

      return args.result;
    },
  };

  return {
    plugin,
    gate,
    reached: reached.promise,
    release: () => {
      release.resolve();
    },
  };
}
