interface CapturedEntry {
  // from the data folder
  readonly path: string;
  readonly mode: number;

  // null for a folder
  readonly bytes: Buffer | null;
}

// What a test impd had in its database and its data folder at one moment
export interface CapturedHost {
  readonly dataDir: string;
  readonly records: Buffer;

  // each folder comes before what it holds
  readonly entries: readonly CapturedEntry[];
}
