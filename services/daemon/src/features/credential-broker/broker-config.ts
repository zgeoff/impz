import type { Subnet } from '../../core/drivers/network/derive-slot-address';

export interface BrokerConfig {
  readonly dataDir: string;
  readonly subnet: Subnet;
  readonly portBase: number;
  readonly brokerPort: number;

  // null: the broker makes no identity tokens, and still adds credentials
  readonly identityIssuer: string | null;
}
