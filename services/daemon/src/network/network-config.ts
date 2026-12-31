import type { TailnetNamesConfig } from '../features/tailnet-names/tailnet-names-config';
import type { ImpsConfig } from '../imps/imps-config';
import type { HttpsConfig } from '../platform/http/proxy/https-config';

export interface NetworkConfig extends ImpsConfig {
  readonly apiPort: number;
  readonly brokerPort: number;

  // null: the feature is off
  readonly identityIssuer: string | null;
  readonly egressDnsPort: number;
  readonly hostTcpPorts: readonly number[];
  readonly egressDeny: readonly string[];
  readonly https: HttpsConfig | null;
  readonly tailnetNames: TailnetNamesConfig | null;
}
