export interface BrokerConfig {
  readonly dataDir: string;
  readonly brokerPort: number;

  // null: the broker makes no identity tokens, and still adds credentials
  readonly identityIssuer: string | null;
}
