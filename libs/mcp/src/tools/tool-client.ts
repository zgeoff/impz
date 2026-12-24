import type { ImpClient } from '@impz/client';

export interface ToolClient {
  readonly system: Pick<ImpClient['system'], 'features' | 'info'>;
  readonly imps: Pick<
    ImpClient['imps'],
    'list' | 'get' | 'create' | 'destroy' | 'sleep' | 'url' | 'fork'
  >;
  readonly operations: Pick<ImpClient['operations'], 'wait'>;
  readonly leases: Pick<ImpClient['leases'], 'list'>;
  readonly images: Pick<ImpClient['images'], 'list'>;
  readonly checkpoints: Pick<ImpClient['checkpoints'], 'create' | 'list' | 'restore' | 'delete'>;
  readonly openExec: ImpClient['openExec'];
}
