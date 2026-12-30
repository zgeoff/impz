import type { ColdBoot } from '@impz/api';
import type { AgentDial } from '../imps-contract/agent-dial';
import type { AgentAttachRequest, AgentExecRequest } from './exec-stream';

export interface StreamGuest {
  readonly id: string;
  readonly name: string;
  readonly dial: AgentDial;
}

export interface StreamOptions {
  readonly signal: AbortSignal | undefined;
  readonly readColdBoots: (impID: string) => Promise<readonly ColdBoot[]>;
}

export type AgentStreamStart =
  | { readonly kind: 'exec'; readonly request: AgentExecRequest }
  | { readonly kind: 'attach'; readonly request: AgentAttachRequest };

export interface CheckedAttach {
  readonly request: AgentAttachRequest;

  // the run to attach to; null when the guest listed none under the name
  readonly generation: string | null;
}
