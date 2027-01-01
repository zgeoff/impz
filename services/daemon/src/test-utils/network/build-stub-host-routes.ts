import type { HostRoutes } from '../../services/network-policy/create-reach-policy';

type StubHostRoutesOptions = Partial<HostRoutes>;

export function buildStubHostRoutes(options: Readonly<StubHostRoutesOptions> = {}) {
  const state: { failure: string | null } = { failure: null };
  const uplinks = options.uplinks ?? { ipv4: [], ipv6: [] };

  return {
    deps: {
      readConnected4: (): Promise<readonly string[]> => Promise.resolve(options.connected4 ?? []),
      readConnected6: (): Promise<readonly string[]> => Promise.resolve(options.connected6 ?? []),
      readUplinks: (): Promise<HostRoutes['uplinks']> =>
        state.failure === null
          ? Promise.resolve(uplinks)
          : Promise.reject(new Error(state.failure)),
    },

    failUplinks: (message: string): void => {
      state.failure = message;
    },

    restoreUplinks: (): void => {
      state.failure = null;
    },
  };
}
