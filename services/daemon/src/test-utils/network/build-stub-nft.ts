import { NftKilledError } from '../../drivers/enforcement/create-nft-writer';
import type { NftRunner } from '../../drivers/enforcement/create-nft-writer';

interface NftRun {
  readonly script: string;
  readonly accepted: boolean;
}

interface Refusal {
  readonly reason: string;
  readonly match: (script: string) => boolean;
  left: number;
}

interface Hold {
  readonly match: (script: string) => boolean;
  readonly reached: PromiseWithResolvers<string>;
  readonly released: PromiseWithResolvers<void>;
}

interface RefuseOptions {
  readonly reason: string;
  readonly match?: (script: string) => boolean;
  readonly times?: number;
}

// `nft -f` applies a script as one transaction, so a refused script changes
// nothing.
export function buildStubNft() {
  const scripts: string[] = [];
  const runs: NftRun[] = [];
  const refusals: Refusal[] = [];
  const holds: Hold[] = [];
  const kills: ((script: string) => boolean)[] = [];

  const runNft: NftRunner = async (script) => {
    const hold = holds.find((each) => each.match(script));

    if (hold !== undefined) {
      holds.splice(holds.indexOf(hold), 1);
      hold.reached.resolve(script);

      await hold.released.promise;
    }

    const refusal = refusals.find((each) => each.left > 0 && each.match(script));

    if (refusal !== undefined) {
      refusal.left -= 1;

      runs.push({ script, accepted: false });
      throw new Error(`nft exited 1: ${refusal.reason}`);
    }

    runs.push({ script, accepted: true });
    scripts.push(script);

    const kill = kills.findIndex((match) => match(script));

    if (kill !== -1) {
      kills.splice(kill, 1);
      throw new NftKilledError('nft exited 137: ');
    }
  };

  const publishedScripts: readonly string[] = scripts;
  const publishedRuns: readonly NftRun[] = runs;

  return {
    runNft,
    scripts: publishedScripts,
    runs: publishedRuns,
    readTable: (): string | null =>
      scripts.findLast((script) => script.startsWith('table inet imp_egress {}\n')) ?? null,

    refuse: (options: Readonly<RefuseOptions>): void => {
      refusals.push({
        reason: options.reason,
        match: options.match ?? (() => true),
        left: options.times ?? Number.POSITIVE_INFINITY,
      });
    },

    // kills the run of the next script that matches, once nft has applied it
    kill: (match: (script: string) => boolean = () => true): void => {
      kills.push(match);
    },

    accept: (): void => {
      refusals.length = 0;
    },

    hold: (match: (script: string) => boolean) => {
      const hold: Hold = {
        match,
        reached: Promise.withResolvers<string>(),
        released: Promise.withResolvers<void>(),
      };

      holds.push(hold);

      return {
        reached: hold.reached.promise,
        release: (): void => {
          hold.released.resolve();
        },
      };
    },
  };
}
