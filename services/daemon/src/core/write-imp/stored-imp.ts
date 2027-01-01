import type { Imp } from './imp';

// An imp as its row alone tells it, for the wiring of impd. What a feature reads is an Imp.
export interface StoredImp extends Omit<Imp, 'coldBoots' | 'imageName' | 'isBusy' | 'uses'> {
  // null when the row names no image
  readonly imageName: string | null;

  // the files that the imp's disk was cloned from; null when none matched its digest
  readonly imageFilesID: string | null;

  // where the guest sits on the network of this host
  readonly ip: string;

  // The VM whose memory the imp sleeps on, as the event of its sleep names it. No row holds it, so it
  // is undefined for an imp that was read from one.
  readonly sleepVMID: string | null | undefined;

  // since when it is awake; `awakeMs` counts only the times that ended
  readonly awakeSinceMs: number | null;

  // whether impd made it to build images in
  readonly isBuilder: boolean;
}
