import * as z from 'zod';
import type { StreamRunner } from '../../platform/process/create-stream-runner';
import { SEND_RECORD_BYTES } from '../../vm/storage/zfs/pick-send-begin-refusal';
import { buildMockSendBegin } from './build-mock-send-begin';
import type { FakeDataset, FakeSnapshot } from './build-stub-zfs';

interface StubZfsStreamContext {
  readonly datasets: Map<string, FakeDataset>;
  readonly snapshots: Map<string, FakeSnapshot>;
  readonly state: { txg: number };
  readonly commands: string[];
  readonly findSnapshotsOf: (dataset: string) => string[];

  // the snapshot's top-level files, by name, as base64
  readonly readSnapshotFiles: (snapshot: string) => Record<string, string>;
  readonly writeReceivedFiles: (snapshot: string, files: Readonly<Record<string, string>>) => void;
}

const FakeStreamSchema = z.object({
  guid: z.string(),
  baseGuid: z.string().nullable(),
  files: z.record(z.string(), z.string()).default({}),
});

// A fake stream is a real begin record, so a check of it passes as it does a real full or
// incremental stream, then a JSON document of the snapshot and its files. The document's last byte
// stands for the end record: the receive commits once the document parses.
export function buildStubZfsStreams(ctx: StubZfsStreamContext): StreamRunner {
  const openSend = (argv: readonly string[]) => {
    const name = argv.at(-1) ?? '';
    const snapshot = ctx.snapshots.get(name);
    const baseIndex = argv.indexOf('-i');
    const base = baseIndex === -1 ? null : ctx.snapshots.get(argv[baseIndex + 1] ?? '');

    if (snapshot === undefined || base === undefined) {
      throw new Error(`fake zfs: ${argv.join(' ')}: no such snapshot`);
    }

    const stream = {
      guid: snapshot.guid,
      baseGuid: base?.guid ?? null,
      files: ctx.readSnapshotFiles(name),
    };

    const begin = buildMockSendBegin({ fromGuid: base === null ? 0n : 1n });

    return new Blob([begin, JSON.stringify(stream)]).stream();
  };

  const runReceive = (argv: readonly string[], stream: z.infer<typeof FakeStreamSchema>) => {
    const target = argv.at(-1) ?? '';
    const [dataset = '', snapshotName = ''] = target.split('@');
    const originArg = argv.find((arg) => arg.startsWith('origin='));
    const origin = originArg?.slice('origin='.length) ?? null;
    const exists = ctx.datasets.has(dataset);

    if (stream.baseGuid === null) {
      if (exists) {
        throw new Error(`cannot receive new filesystem stream: destination '${dataset}' exists`);
      }

      ctx.datasets.set(dataset, { origin: null, txg: ctx.state.txg++ });
    } else if (exists) {
      const latest = ctx
        .findSnapshotsOf(dataset)
        .toSorted(
          (left, right) =>
            (ctx.snapshots.get(left)?.txg ?? 0) - (ctx.snapshots.get(right)?.txg ?? 0),
        )
        .at(-1);

      if (latest === undefined || ctx.snapshots.get(latest)?.guid !== stream.baseGuid) {
        throw new Error(
          `cannot receive incremental stream: most recent snapshot of ${dataset} does not match incremental source`,
        );
      }
    } else {
      if (origin === null || ctx.snapshots.get(origin)?.guid !== stream.baseGuid) {
        throw new Error(`cannot receive: local origin for clone ${dataset} does not exist`);
      }

      ctx.datasets.set(dataset, { origin, txg: ctx.state.txg++ });
    }

    ctx.snapshots.set(`${dataset}@${snapshotName}`, {
      txg: ctx.state.txg++,
      deferDestroy: false,
      guid: stream.guid,
    });

    ctx.writeReceivedFiles(`${dataset}@${snapshotName}`, stream.files);
  };

  return {
    readFrom: (argv) => {
      ctx.commands.push(argv.join(' '));

      return { stdout: openSend(argv), done: Promise.resolve(), stop: () => Promise.resolve() };
    },

    // Real ZFS commits a receive once the stream's end record is in, even when
    // the input fails after it.
    writeTo: async (argv, input) => {
      ctx.commands.push(argv.join(' '));

      const read = { bytes: Buffer.alloc(0), isCommitted: false };

      for await (const chunk of input) {
        read.bytes = Buffer.concat([read.bytes, chunk]);

        const stream = read.isCommitted ? undefined : readFakeStream(read.bytes);

        if (stream !== undefined) {
          runReceive(argv, stream);

          read.isCommitted = true;
        }
      }

      if (!read.isCommitted) {
        throw new Error('cannot receive: the stream ended early');
      }
    },
  };
}

function readFakeStream(bytes: Buffer): z.infer<typeof FakeStreamSchema> | undefined {
  try {
    return FakeStreamSchema.parse(JSON.parse(bytes.subarray(SEND_RECORD_BYTES).toString()));
  } catch {
    return undefined;
  }
}
