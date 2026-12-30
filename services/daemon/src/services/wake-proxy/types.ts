export interface ImpIdentity {
  readonly id: string;
  readonly name: string;
  readonly project: string | null;
}

export interface GuestAddress extends ImpIdentity {
  readonly ip: string;
  readonly httpPort: number;
  readonly servicePorts: Readonly<Record<string, number>>;
  readonly claim?: object | undefined;
}

export interface ResolvedProxyImp {
  readonly imp: ImpIdentity;
  readonly service: { readonly name: string; readonly port: number } | null;
  readonly isStill: (imp: GuestAddress) => boolean;
}

export interface PublicRequest {
  readonly dropAuthorization: boolean;
  readonly release: () => void;
}

export interface ImpRoute {
  readonly label: string;
  readonly public: PublicRequest | null;
  readonly forwardsHost: boolean;
  readonly until?: AbortSignal;
  readonly resolve: () => ResolvedProxyImp | undefined | Promise<ResolvedProxyImp | undefined>;
}

export type BuildErrorPage = (status: number, detail: string, title?: string) => Response;
