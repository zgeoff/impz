import type {
  ProxyIngress,
  ProxyLabels,
  ProxyListenOptions,
  ProxyServer,
} from '../../platform/http/proxy/types';

type LabelLookups = {
  readonly [Scope in keyof ProxyLabels]: (label: string) => Promise<ProxyLabels[Scope] | undefined>;
};

export function createProxyIngress(
  startListener: (options: ProxyListenOptions) => Pick<ProxyServer, 'port' | 'stop'>,
  lookup: LabelLookups,
): ProxyIngress {
  return {
    findLabel: (label, scope) => lookup[scope](label),
    listen: (options) => {
      const until = new AbortController();

      const server = startListener({
        ...options,
        route: async (request) => {
          const route = await options.route(request);

          if (route.kind !== 'imp') {
            return route;
          }

          return {
            ...route,
            until:
              route.until === undefined
                ? until.signal
                : AbortSignal.any([until.signal, route.until]),
          };
        },
      });

      return {
        port: server.port ?? null,
        close: (how) => {
          if (how === 'now') {
            until.abort();
          }

          return server.stop(how === 'now');
        },
      };
    },
  };
}
