import {
  BackupRunSchema,
  parseStoredBackupRestore,
  parseStoredStorageGc,
  pickMadeCheckpoint,
} from '@impz/api';
import type {
  BackupRestore,
  BackupRun,
  Changed,
  Checkpoint,
  ForkResult,
  Image,
  Imp,
  ImpContract,
  Operation,
  StorageGc,
  UpdateResult,
} from '@impz/api';
import { ORPCError, OperationError, waitForOperation } from '@impz/client';
import type { RouterContractClient } from '@orpc/contract';
import invariant from 'tiny-invariant';

const IMP_CHANGES = [
  'start',
  'stop',
  'sleep',
  'wake',
  'update',
  'resizeDisk',
  'fork',
  'remove',
] as const;

const CHECKPOINT_CHANGES = ['create', 'restore'] as const;

type Client = RouterContractClient<ImpContract>;

type ImpChange = (typeof IMP_CHANGES)[number];

type CheckpointChange = (typeof CHECKPOINT_CHANGES)[number];

type SettledCall<Input, Options, Result> = (
  input: Omit<Input, 'waitSeconds'>,
  options?: Options,
) => Promise<Result>;

type SettledImpCall<Name extends ImpChange, Result> = SettledCall<
  Parameters<Client['imps'][Name]>[0],
  Parameters<Client['imps'][Name]>[1],
  Result
>;

type SettledCheckpointCall<Name extends CheckpointChange, Result> = SettledCall<
  Parameters<Client['checkpoints'][Name]>[0],
  Parameters<Client['checkpoints'][Name]>[1],
  Result
>;

type SettledImpChanges = {
  readonly [Name in 'start' | 'stop' | 'sleep' | 'wake' | 'resizeDisk']: SettledImpCall<Name, Imp>;
} & {
  readonly update: SettledImpCall<'update', UpdateResult>;
  readonly fork: SettledImpCall<'fork', ForkResult>;

  // the answer that impd gives at the end, since a removal leaves no imp to return
  readonly remove: SettledImpCall<'remove', Changed<null>>;

  // returns the operation at once, for the tests that act while the imp is made
  readonly startCreate: (
    ...call: Parameters<Client['imps']['create']>
  ) => ReturnType<Client['operations']['get']>;
};

interface SettledCheckpointChanges {
  readonly create: SettledCheckpointCall<'create', Checkpoint>;
  readonly restore: SettledCheckpointCall<'restore', Imp>;
}

interface SettledTemplates {
  readonly create: SettledCall<
    Parameters<Client['templates']['create']>[0],
    Parameters<Client['templates']['create']>[1],
    Image
  >;
}

type SettledImps = Omit<Client['imps'], ImpChange> & SettledImpChanges;

type SettledCheckpoints = Omit<Client['checkpoints'], CheckpointChange> & SettledCheckpointChanges;

type Backups = Client['backups'];

interface SettledBackups extends Pick<Backups, 'list'> {
  readonly run: (
    input?: Readonly<Record<string, never>>,
    options?: Parameters<Backups['run']>[1],
  ) => Promise<BackupRun>;
  readonly restore: SettledCall<
    Parameters<Backups['restore']>[0],
    Parameters<Backups['restore']>[1],
    BackupRestore
  >;
  readonly check: SettledCall<
    Parameters<Backups['check']>[0],
    Parameters<Backups['check']>[1],
    void
  >;
}

interface SettledSystem extends Omit<Client['system'], 'gc'> {
  readonly gc: SettledCall<
    Parameters<Client['system']['gc']>[0],
    Parameters<Client['system']['gc']>[1],
    StorageGc
  >;
}

export type SettledClient = Omit<
  Client,
  'imps' | 'checkpoints' | 'templates' | 'backups' | 'system'
> & {
  readonly imps: SettledImps;
  readonly checkpoints: SettledCheckpoints;
  readonly templates: SettledTemplates;
  readonly backups: SettledBackups;
  readonly system: SettledSystem;
};

const WAITS = { waitSeconds: 25 } as const;

// A client whose changes return the imp, the checkpoint or the template once they are done, and whose
// work on the host returns its report, for the tests that only need that state. A change that failed
// throws its code, its message and its operation's ID, whenever it ended.
export function buildSettledClient(client: Client): SettledClient {
  const waitForEnd = async (changed: Changed<unknown>): Promise<Operation> => {
    const operationID = changed.operationID;

    invariant(operationID !== null, 'work that runs or failed has an operation');

    if (changed.state !== 'running') {
      throw new ORPCError(changed.error?.code ?? changed.state, {
        message: changed.error?.message,
        data: { operationID },
      });
    }

    try {
      return await waitForOperation(client, operationID);
    } catch (error) {
      if (error instanceof OperationError) {
        throw new ORPCError(error.code, { message: error.message, data: { operationID } });
      }

      throw error;
    }
  };

  const settle = async <T>(
    answer: Promise<Changed<T>>,
    readResult: (impID: string, ended: Operation) => Promise<T>,
  ): Promise<T> => {
    const changed = await answer;

    if (changed.result !== null) {
      return changed.result;
    }

    const ended = await waitForEnd(changed);

    invariant(ended.impID !== null, 'a change of an imp names it');

    return readResult(ended.impID, ended);
  };

  // for work on the host itself, whose operation keeps what it reported
  const settleReport = async <T>(
    answer: Promise<Changed<T>>,
    parse: (stored: unknown) => T,
  ): Promise<T> => {
    const changed = await answer;

    if (changed.result !== null) {
      return changed.result;
    }

    const ended = await waitForEnd(changed);

    return parse(ended.result);
  };

  const readImp = (name: string): Promise<UpdateResult> => client.imps.get({ name });

  const readMade = async (name: string, ended: Operation): Promise<Checkpoint> => {
    const checkpoints = await client.checkpoints.list({ name });

    const made = pickMadeCheckpoint(checkpoints, ended);

    invariant(made, 'a checkpoint that was made is listed');

    return made;
  };

  const imps = client.imps;
  const checkpoints = client.checkpoints;

  const impChanges: SettledImpChanges = {
    start: (input, options) => settle(imps.start({ ...WAITS, ...input }, options), readImp),
    stop: (input, options) => settle(imps.stop({ ...WAITS, ...input }, options), readImp),
    sleep: (input, options) => settle(imps.sleep({ ...WAITS, ...input }, options), readImp),
    wake: (input, options) => settle(imps.wake({ ...WAITS, ...input }, options), readImp),
    update: (input, options) => settle(imps.update({ ...WAITS, ...input }, options), readImp),
    resizeDisk: (input, options) =>
      settle(imps.resizeDisk({ ...WAITS, ...input }, options), readImp),
    fork: (input, options) =>
      settle(imps.fork({ ...WAITS, ...input }, options), () =>
        Promise.reject(
          new Error('only the answer of a fork says what it left: read it from buildRawClient'),
        ),
      ),
    remove: async (input, options) => {
      const removed = await imps.remove({ ...WAITS, ...input }, options);

      if (removed.state !== 'succeeded') {
        await waitForEnd(removed);
      }

      return { ...removed, state: 'succeeded', result: null, error: null };
    },
    startCreate: async (input, options) => {
      const begun = await imps.create(input, options);

      invariant(begun.operationID !== null, 'a create stores its operation');

      return client.operations.get({ id: begun.operationID });
    },
  };

  const checkpointChanges: SettledCheckpointChanges = {
    create: (input, options) =>
      settle(checkpoints.create({ ...WAITS, ...input }, options), readMade),
    restore: (input, options) =>
      settle(checkpoints.restore({ ...WAITS, ...input }, options), readImp),
  };

  const templates: SettledTemplates = {
    create: (input, options) =>
      settle(client.templates.create({ ...WAITS, ...input }, options), async () => {
        const images = await client.images.list();

        const made = images.find((image) => image.name === input.name);

        invariant(made, 'a template that was made is listed');

        return made;
      }),
  };

  const settledImps = buildOverlay(imps, impChanges);
  const settledCheckpoints = buildOverlay(checkpoints, checkpointChanges);

  invariant(hasSettledImps(settledImps));
  invariant(hasSettledCheckpoints(settledCheckpoints));

  const backups = client.backups;
  const system = client.system;

  const settledBackups: SettledBackups = {
    list: backups.list,
    run: (_input, options) =>
      settleReport(backups.run(WAITS, options), (stored) => BackupRunSchema.parse(stored)),
    restore: (input, options) =>
      settleReport(backups.restore({ ...WAITS, ...input }, options), parseStoredBackupRestore),
    check: async (input, options) => {
      const checked = await backups.check({ ...WAITS, ...input }, options);

      if (checked.state !== 'succeeded') {
        await waitForEnd(checked);
      }
    },
  };

  const settledSystem: SettledSystem = {
    info: system.info,
    features: system.features,
    fits: system.fits,
    copyDatabase: system.copyDatabase,
    gc: (input, options) =>
      settleReport(system.gc({ ...WAITS, ...input }, options), parseStoredStorageGc),
  };

  return {
    ...client,
    imps: settledImps,
    checkpoints: settledCheckpoints,
    templates,
    backups: settledBackups,
    system: settledSystem,
  };
}

// the calls of an oRPC client come from a proxy, so a spread would lose them
function buildOverlay(calls: object, changes: object): object {
  return new Proxy(calls, {
    get: (target, name) => {
      const source = Object.hasOwn(changes, name) ? changes : target;
      const found: unknown = Reflect.get(source, name);

      return found;
    },
  });
}

function hasSettledImps(calls: object): calls is SettledImps {
  return [...IMP_CHANGES, 'startCreate'].every(
    (change) => typeof Reflect.get(calls, change) === 'function',
  );
}

function hasSettledCheckpoints(calls: object): calls is SettledCheckpoints {
  return CHECKPOINT_CHANGES.every((change) => typeof Reflect.get(calls, change) === 'function');
}
