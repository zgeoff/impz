import type { SystemInfo } from '@impz/api';

export type HttpsInfo = NonNullable<SystemInfo['https']>;

// null: Tailscale gave no answer. An address of null: this host has none on the tailnet.
export type ReadTailnet = () => Promise<{ readonly address: string | null } | null>;

export interface Loop {
  readonly stop: () => Promise<void>;
}

// runs the task one interval after the last run ended, and logs a run that fails
export type StartLoop = (label: string, intervalMs: number, task: () => Promise<void>) => Loop;

// the file is whole after a crash or a power loss: either the old text or the new one
export type WriteFile = (path: string, text: string, options: FileOptions) => void;

interface FileOptions {
  readonly mode: number;
}

export type BuildErrorPage = (status: number, detail: string) => Response;
