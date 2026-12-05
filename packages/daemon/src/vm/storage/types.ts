// A key that a migrated artifact carries names files where today's layout keeps them: an image's
// digest, `<impId>/<checkpointId>`, `<impId>/sleep` for an imp's sleep memory, or
// `<impId>/new-<operationId>` for the folder that a sleep writes into. A new key is its ID.
export type ParsedStorageKey =
  | { readonly kind: 'artifact'; readonly key: string }
  | { readonly kind: 'legacy-image'; readonly digest: string }
  | {
      readonly kind: 'legacy-checkpoint';
      readonly impId: string;
      readonly checkpointId: string;
    }

  // the files of an imp's sleep memory, where its snapshot folder keeps them
  | { readonly kind: 'legacy-sleep'; readonly impId: string }

  // The folder in an imp's snapshot folder that a sleep's snapshot is written into, where the imp's
  // jail can reach it, until the sleep commits it as an artifact.
  | { readonly kind: 'sleep-stage'; readonly impId: string; readonly operationId: string };
