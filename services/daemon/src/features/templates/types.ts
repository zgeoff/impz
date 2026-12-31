import type { GuestArch, ImpState } from '@impz/api';
import type { Refused } from '../../core/tables/refused';
import type { FilesID } from '../../core/tables/types';
import type { CheckedTarget } from '../../core/write-imp/ask';

// the imp that the work is about, and who asked for it
export interface TemplateWork {
  readonly impID: string;
  readonly startedBy: string;
}

export interface TemplateSteps<Copied, Image> {
  // The signal aborts at a cancel. A copy that fails or refuses leaves nothing.
  readonly copy: (signal: AbortSignal) => Promise<Copied | Refused>;

  // drops a whole copy that a cancel left without a name
  readonly dropCopy: () => Promise<void>;

  // Names the copy, or drops it and throws. No cancel lands once it has begun.
  readonly publish: (copied: Copied) => Promise<Image>;
}

export interface SourceImp {
  readonly id: string;
  readonly name: string;
  readonly project: string | null;
  readonly state: ImpState;
  readonly isBackedUp: boolean;
}

// the source imp while this feature has its turn
interface HeldSource {
  readonly imp: SourceImp;

  // copies the disk into saved files that wait for a name; wakes a sleeping imp first
  readonly capture: (files: FilesID) => Promise<void>;
}

interface NewTemplate<PublishCheck> {
  readonly name: string;
  readonly ref: string;
  readonly digest: string;
  readonly arch: GuestArch;
  readonly sourceImpID: string;
  readonly check: PublishCheck;
}

interface MadeTemplate {
  readonly imp: string;
  readonly name: string;
  readonly durationMs: number;
}

interface FoundSource {
  readonly impID: string;

  // the same imp by its ID, so a name that changes hands doesn't change what is copied
  readonly source: CheckedTarget;
}

export interface TemplateDeps<Image, PublishCheck> {
  readonly readSource: (source: CheckedTarget) => Promise<FoundSource>;
  readonly runOperation: <Copied>(
    work: TemplateWork,
    steps: TemplateSteps<Copied, Image>,
  ) => Promise<Image | Refused>;

  // refuses a name that an alias, another kind of image or impd itself has
  readonly requireNewName: (name: string) => Promise<unknown>;

  // the signal ends the wait for the turn, and nothing after it
  readonly withSource: <T>(
    source: CheckedTarget,
    signal: AbortSignal,
    work: (held: HeldSource) => Promise<T>,
  ) => Promise<T>;

  // names the files in one transaction, and drops them when it refuses
  readonly publishImage: (files: FilesID, image: NewTemplate<PublishCheck>) => Promise<Image>;
  readonly dropFiles: (files: FilesID) => Promise<void>;
  readonly arch: GuestArch;
  readonly newID: () => string;
  readonly now: () => number;
  readonly logMade: (made: MadeTemplate) => void;
}
