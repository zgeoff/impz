export type ToolContents =
  | { readonly kind: 'binary' }
  | { readonly kind: 'archived-binary'; readonly member: string }
  | { readonly kind: 'archived-folder'; readonly member: string; readonly binary: string };

export interface PinnedTool {
  readonly repo: string;
  readonly version: string;
  readonly sha256: string;
  readonly tag: string;
  readonly asset: string;
  readonly contents: ToolContents;
}

export interface ToolInstallPlan {
  readonly name: string;
  readonly version: string;
  readonly sha256: string;
  readonly download: {
    readonly repo: string;
    readonly tag: string;
    readonly asset: string;
    readonly path: string;
  };

  // a folder emptied before each extraction, so nothing from an earlier install stays in it
  readonly extraction: {
    readonly folder: string;
    readonly member: string;
  } | null;

  readonly copy: { readonly from: string; readonly to: string } | null;
  readonly pathEntry: string;
  readonly probe: string;
}

export interface ToolInstallDependencies {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly runCommand: (
    command: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
  ) => Promise<number>;
  readonly readFile: (path: string) => Uint8Array;
  readonly removeFolder: (path: string) => void;
  readonly createFolder: (path: string) => void;
  readonly writeExecutable: (from: string, to: string) => void;
  readonly writePathEntry: (entry: string) => void;
}

export type ToolInstallOutcome =
  | { readonly kind: 'installed' }
  | { readonly kind: 'sum-mismatch'; readonly sha256: string }
  | { readonly kind: 'command-failed'; readonly command: string; readonly exitCode: number };
