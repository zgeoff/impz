import type { ImpID, ShowImp, StopNotice } from '../../core/types';
import type { ImpRecord } from '../../platform/db/list-imps';

// Writes what the features do once the stop has happened, and returns the imp as it is then.
export type FinishStop = (stopped: ImpRecord) => Promise<ImpRecord>;

// The points where an imp's life, its view and its move ask the features, in no feature's name.
export interface FeaturePoints {
  // throws the first refusal
  readonly askStop: (imp: ImpRecord, stop: StopNotice) => Promise<FinishStop>;
  readonly readViews: (ids: readonly ImpID[]) => Promise<ShowImp>;

  // what a move of the imp leaves behind, each in words
  readonly readLeftBehind: (id: ImpID) => Promise<string[]>;
}
