import type { GuestArch, Image, ImpState } from '@impz/api';
import type { Call, Principal } from '../../api/types';
import type { Begun } from '../../core/events/types';
import type { Refused } from '../../core/tables/refused';
import type { FilesID } from '../../core/tables/types';

export type Caller = Pick<Call, 'impID' | 'imp' | 'by' | 'caller'>;

// the imp that the work is about, and who asked for it
export interface TemplateWork {
  readonly impID: string;
  readonly startedBy: string;
}

export interface TemplateSteps<Copied, Published> {
  // The signal aborts at a cancel. A copy that fails or refuses leaves nothing.
  readonly copy: (signal: AbortSignal) => Promise<Copied | Refused>;

  // drops a whole copy that a cancel left without a name
  readonly dropCopy: () => Promise<void>;

  // Names the copy, or drops it when it fails or refuses. No cancel lands once it has begun.
  readonly publish: (copied: Copied) => Promise<Published | Refused>;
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

interface NewTemplate {
  readonly name: string;
  readonly ref: string;
  readonly digest: string;
  readonly arch: GuestArch;
  readonly sourceImpID: string;

  // who must still manage the host when the image gets its name
  readonly publisher: Principal;
}

interface MadeTemplate {
  readonly imp: string;
  readonly name: string;
  readonly durationMs: number;
}

export interface TemplateDeps<Published> {
  // runs work that a caller asked for, and answers with the first operation that it stores
  readonly begin: <T>(
    startedBy: Principal['id'],
    work: () => Promise<T | Refused>,
  ) => Promise<Begun<T> | Refused>;
  readonly runOperation: <Copied>(
    work: TemplateWork,
    steps: TemplateSteps<Copied, Published>,
  ) => Promise<Published | Refused>;

  // refuses a caller that doesn't manage the host
  readonly checkPublisher: (principal: Principal) => Promise<Refused | null>;

  // refuses a name that an alias, another kind of image or impd itself has
  readonly checkNewName: (name: string) => Promise<Refused | null>;

  // Waits for the imp's turn, and then checks the caller again. The signal ends the wait, and
  // nothing after it.
  readonly withSource: <T>(
    call: Caller,
    signal: AbortSignal,
    work: (held: HeldSource) => Promise<T>,
  ) => Promise<T | Refused>;

  // names the files in one transaction, and drops them when it refuses
  readonly publishImage: (files: FilesID, image: NewTemplate) => Promise<Published | Refused>;
  readonly dropFiles: (files: FilesID) => Promise<void>;
  readonly showImage: (image: Published) => Promise<Image>;

  // the caller as an operation's row stores them
  readonly formatStarter: (id: Principal['id']) => string;
  readonly arch: GuestArch;
  readonly newID: () => string;
  readonly now: () => number;
  readonly logMade: (made: MadeTemplate) => void;
}
