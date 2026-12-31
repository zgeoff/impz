import type { Subnet } from '../../host-net/net/derive-slot-address';

export interface BrokerConfig {
  readonly dataDir: string;
  readonly subnet: Subnet;
  readonly portBase: number;
  readonly brokerPort: number;

  // null: the feature is off
  readonly identityIssuer: string | null;
}
