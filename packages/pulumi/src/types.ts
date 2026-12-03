import type { ImpClient } from '@impz/client';
import type { CheckFailure, Props } from './values';

export interface CheckOutcome {
  // what the engine keeps as the resource's inputs; a secret is marked
  readonly inputs: Props;
  readonly failures: readonly CheckFailure[];
}

export interface ResourceDiff {
  readonly changes: boolean;

  // the input properties whose change replaces the resource
  readonly replaces: readonly string[];
}

export interface ResourceState {
  readonly id: string;

  // a secret is marked
  readonly props: Props;
  readonly inputs: Props;
}

export interface ResourceChange {
  readonly id: string;
  readonly olds: Props;
  readonly news: Props;
  readonly isPreview: boolean;
}

// One resource type's behaviour. It reads plain values, with Pulumi's wrappers stripped and an
// unknown value as UNKNOWN, and marks each secret it returns with buildSecretValue.
export interface ResourceHandler {
  readonly check: (olds: Props, news: Props) => CheckOutcome | Promise<CheckOutcome>;
  readonly diff: (olds: Props, news: Props) => ResourceDiff | Promise<ResourceDiff>;
  readonly create: (
    client: ImpClient,
    inputs: Props,
    isPreview: boolean,
  ) => Promise<{ readonly id: string; readonly outs: Props }>;

  // null when the resource is gone
  readonly read: (client: ImpClient, id: string, props: Props) => Promise<ResourceState | null>;
  readonly update: (client: ImpClient, change: ResourceChange) => Promise<{ readonly outs: Props }>;
  readonly remove: (client: ImpClient, id: string, props: Props) => Promise<void>;
}
