import type { ImpRecord } from '../../platform/db/list-imps';
import type { AgentDial } from '../../vm/imps-contract/agent-dial';

export type BrokerExecEnv =
  | { readonly kind: 'ready'; readonly env: readonly string[] }
  | { readonly kind: 'ungranted' }
  | { readonly kind: 'untrusted'; readonly detail: string };

export type ReadBrokerExecEnv = (
  imp: ImpRecord,
  dial: AgentDial,
  signal?: AbortSignal,
) => Promise<BrokerExecEnv>;

export const PROXY_VARIABLE = 'HTTPS_PROXY';
