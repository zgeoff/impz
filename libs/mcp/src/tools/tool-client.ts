import type { ImpClient, waitForOperation } from '@impz/client';

type WaitingClient = Parameters<typeof waitForOperation>[0];

export interface ToolClient extends WaitingClient {
  readonly system: Pick<ImpClient['system'], 'features' | 'info'>;
  readonly imps: Pick<
    ImpClient['imps'],
    'list' | 'get' | 'create' | 'remove' | 'sleep' | 'url' | 'fork'
  >;
  readonly images: Pick<ImpClient['images'], 'list'>;
  readonly checkpoints: Pick<ImpClient['checkpoints'], 'create' | 'list' | 'restore' | 'remove'>;
  readonly openExec: ImpClient['openExec'];
}
