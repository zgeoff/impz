import type { PublicMcpConfig } from '../features/sign-in/oauth/public-mcp-config';
import type { NetworkConfig } from '../network/network-config';
import type { TailnetRule } from '../services/access/auth/create-tailnet-identities';

export interface IdentityConfig extends NetworkConfig {
  readonly tailnetRules: readonly TailnetRule[] | null;
  readonly publicMcp: PublicMcpConfig | null;
}
