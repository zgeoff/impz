export type CARequestInit = Omit<RequestInit, 'tls'> & {
  readonly tls?: { readonly ca: readonly string[] };
};

export type SendWithCA = (url: string, init: Readonly<CARequestInit>) => Promise<Response>;

export function createSendWithCA(fetch: typeof globalThis.fetch): SendWithCA {
  return (url, init) => {
    const tls = init.tls === undefined ? {} : { tls: { ca: [...init.tls.ca] } };

    return fetch(url, { ...init, ...tls });
  };
}
