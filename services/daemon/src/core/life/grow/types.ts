export interface StoppedDiskFit {
  readonly findPaths: (id: string) => { readonly disk: string };

  // false when the filesystem was not unmounted cleanly, so the host leaves it alone
  readonly growFilesystem: (disk: string) => Promise<boolean>;
}
