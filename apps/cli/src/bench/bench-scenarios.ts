import type { Imp, ImpChangeReason, Operation } from '@impz/api';
import { waitForOperation } from '@impz/client';
import { waitForCheckpoint, waitForImpChange } from '@impz/client/internal';
import { toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import type { ImpClient } from '../config/create-imp-client';
import { WAIT_SECONDS } from '../operations/constants';
import { changeImp } from './change-imp';
import { pickCreatedName } from './pick-created-name';
import { readImp } from './read-imp';
import { removeOwnedImp } from './remove-owned-imp';

export interface BenchSettings {
  readonly memoryMib: number | null;
  readonly image: string | null;
  readonly awakeMs: number;

  // how long a wake scenario's imp sleeps before its timed wake
  readonly asleepMs: number;
}

interface BenchSubject {
  readonly client: ImpClient;
  readonly name: string;
  readonly settings: BenchSettings;
  readonly wait: (durationMs: number) => Promise<void>;

  // by name, the id of each imp that this run's own create call returned; the
  // bench acts only on an imp whose id still matches, since impd acts by name
  // and another run may destroy the imp and make a new one under it
  readonly owned: Map<string, string>;

  // names that hold an imp nothing proves is the run's; the bench leaves them
  // alone and reports them
  readonly leftovers: Set<string>;
}

// A scenario returns its timed step, so the bench times nothing the arrange
// did, and the step resolves to the imp its call returned, which names the
// change event it caused. `impz bench <name>` runs a scenario on this list.
type BenchStep = () => Promise<Imp>;

export interface BenchScenario {
  readonly name: string;
  readonly description: string;
  readonly reason: ImpChangeReason;
  readonly arrange: (subject: BenchSubject) => Promise<BenchStep>;
}

export const BENCH_SCENARIOS: readonly BenchScenario[] = [
  {
    name: 'create',
    description: 'create an imp and boot it',
    reason: 'booted',
    arrange: async (subject) => {
      await removeImpIfPresent(subject);

      return () => createImp(subject);
    },
  },
  {
    name: 'wake',
    description: 'wake an imp that went to sleep after it woke',
    reason: 'woke',
    arrange: async (subject) => {
      const isNew = await bringAwake(subject);

      if (isNew) {
        await sleepImp(subject);
        await changeImp(subject.client, 'wake', subject.name);
      }

      await sleepBeforeWake(subject);

      return () => changeImp(subject.client, 'wake', subject.name);
    },
  },
  {
    name: 'wake-young',
    description: 'wake an imp that went to sleep right after a cold boot',
    reason: 'woke',
    arrange: async (subject) => {
      await bringAwake(subject);
      await changeImp(subject.client, 'stop', subject.name);
      await changeImp(subject.client, 'start', subject.name);
      await sleepBeforeWake(subject);

      return () => changeImp(subject.client, 'wake', subject.name);
    },
  },
  {
    name: 'restore',
    description: 'restore an awake imp to a checkpoint',
    reason: 'restored',
    arrange: async (subject) => {
      await bringAwake(subject);

      const checkpoint = await ensureBenchCheckpoint(subject);

      return () => restoreImp(subject, checkpoint);
    },
  },
  {
    name: 'sleep',
    description: 'put an awake imp to sleep',
    reason: 'slept',
    arrange: async (subject) => {
      await bringAwake(subject);
      await waitOwned(subject);

      return () => changeImp(subject.client, 'sleep', subject.name);
    },
  },
];

// a removed name is no longer the run's, so another run may take it before
// the next create, which then fails as CONFLICT and claims nothing
async function removeImpIfPresent(subject: BenchSubject): Promise<void> {
  const id = subject.owned.get(subject.name);

  if (id === undefined) {
    return;
  }

  const removal = await removeOwnedImp(subject.client, subject.name, id);

  match(removal.outcome)
    .with('failed', () => {
      throw removal.error;
    })
    .with('replaced', () => subject.leftovers.add(subject.name))
    .with('removed', () => null)
    .exhaustive();

  subject.owned.delete(subject.name);
}

// The run claims an imp once its own create call named it, whether or not the create then succeeds.
async function createImp(subject: BenchSubject): Promise<Imp> {
  const operation = await startCreate(subject);

  invariant(operation.impID !== null, 'a create names its imp');

  subject.owned.set(subject.name, operation.impID);

  await waitForOperation(subject.client, operation.id);

  return subject.client.imps.get({ name: operation.impID });
}

async function startCreate(subject: BenchSubject): Promise<Operation> {
  try {
    const begun = await subject.client.imps.create({
      name: subject.name,
      ...(subject.settings.memoryMib !== null && { memoryMib: subject.settings.memoryMib }),
      ...(subject.settings.image !== null && { image: subject.settings.image }),
    });

    invariant(begun.operationID !== null, 'a create stores its operation');

    return await subject.client.operations.get({ id: begun.operationID });
  } catch (error) {
    const holder = await toSettledResult(readImp(subject.client, subject.name));

    const isNameHeld = holder.status === 'fulfilled' && holder.value !== null;

    match(pickCreatedName({ error, isNameHeld }))
      .with('leftover', () => subject.leftovers.add(subject.name))
      .with('none', () => null)
      .exhaustive();

    throw error;
  }
}

// returns whether it created the imp, which has then never woken
async function bringAwake(subject: BenchSubject): Promise<boolean> {
  const imp = await readOwnedImp(subject);

  if (imp === null) {
    await createImp(subject);

    return true;
  }

  await match(imp.state)
    .with('running', () => Promise.resolve())
    .with('sleeping', () => changeImp(subject.client, 'wake', subject.name))
    .with('stopped', () => changeImp(subject.client, 'start', subject.name))
    .with('creating', 'error', (state) => {
      throw new Error(`${subject.name} is ${state}`);
    })
    .exhaustive();

  return false;
}

// impd acts by name, so the bench reads the imp before it acts and refuses one
// whose id is not the one its create returned
async function readOwnedImp(subject: BenchSubject): Promise<Imp | null> {
  const imp = await readImp(subject.client, subject.name);

  if (imp === null) {
    subject.owned.delete(subject.name);

    return null;
  }

  if (subject.owned.get(subject.name) !== imp.id) {
    subject.owned.delete(subject.name);
    subject.leftovers.add(subject.name);
    throw new Error(`${subject.name} exists, and this run did not create it`);
  }

  return imp;
}

async function sleepImp(subject: BenchSubject): Promise<void> {
  await waitOwned(subject);
  await changeImp(subject.client, 'sleep', subject.name);
}

// a wait gives another run time to replace the imp, so the bench reads it again
async function waitOwned(subject: BenchSubject): Promise<void> {
  await subject.wait(subject.settings.awakeMs);

  if ((await readOwnedImp(subject)) === null) {
    throw new Error(`${subject.name} went while the bench waited`);
  }
}

// impd's work after a sleep, such as the read of a memory file into the page
// cache, runs while the imp sleeps, so a timed wake that follows at once never
// sees it done
async function sleepBeforeWake(subject: BenchSubject): Promise<void> {
  await sleepImp(subject);

  await subject.wait(subject.settings.asleepMs);
}

const CHECKPOINT_LABEL = 'bench';

async function ensureBenchCheckpoint(subject: BenchSubject): Promise<string> {
  const checkpoints = await subject.client.checkpoints.list({ name: subject.name });

  const found = checkpoints.find((checkpoint) => checkpoint.label === CHECKPOINT_LABEL);

  if (found !== undefined) {
    return found.id;
  }

  const changed = await subject.client.checkpoints.create({
    name: subject.name,
    label: CHECKPOINT_LABEL,
    waitSeconds: WAIT_SECONDS,
  });

  const made = await waitForCheckpoint(subject.client, changed);

  return made.id;
}

async function restoreImp(subject: BenchSubject, checkpoint: string): Promise<Imp> {
  const changed = await subject.client.checkpoints.restore({
    name: subject.name,
    checkpoint,
    waitSeconds: WAIT_SECONDS,
  });

  return waitForImpChange(subject.client, changed);
}
