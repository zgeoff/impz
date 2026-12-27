import type { Imp } from '@impz/daemon/host/core/imp';
import type { Json, Log } from '@impz/daemon/host/core/types';
import type { ApiPart } from '../api/api-part';
import type { Feature } from '../core/feature';
import type { OpenGuest } from '../core/held';
import type { Imps } from '../core/imps';

export interface GuestReading {
  readonly tcpConnections: number;

  // as the agent lists them; the agent protocol owns the type
  readonly sessions: readonly Json[];

  // the inner container; null from an agent that can't tell
  readonly inner: Json | null;
}

interface GuestAnswered {
  readonly kind: 'answered';
  readonly reading: GuestReading;
  readonly cpuMs: number | null;
}

// awake and free, and gave no answer
interface GuestSilent {
  readonly kind: 'silent';
  readonly cpuMs: number | null;
}

// busy or claimed: nobody asked it
interface GuestSkipped {
  readonly kind: 'skipped';
}

export type Seen = GuestAnswered | GuestSilent | GuestSkipped;

export type FollowGuest = (imp: Imp, seen: Seen) => Promise<void>;

export interface GuestActivity extends Feature, Required<Pick<ApiPart, 'impFields'>> {
  // the last answer from this run of the VM; null after a silence, a sleep or a cold boot
  readonly readLast: (imp: Imp) => GuestReading | null;
}

export interface GuestFollower {
  // for the log
  readonly name: string;
  readonly follow: FollowGuest;
}

export interface ActivityDeps {
  readonly imps: Pick<Imps, 'listImps' | 'openGuest' | 'repairImp' | 'readUsage'>;

  // has 1 s, and then throws
  readonly ask: (dial: OpenGuest['dial']) => Promise<GuestReading>;

  // called one after another for each imp, in this order
  readonly followers: readonly GuestFollower[];
  readonly log: Log;
}
