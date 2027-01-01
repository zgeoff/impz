import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import * as z from 'zod';
import { exportImp } from '../../core/definition/export-imp';
import type { CopyParts } from '../../core/definition/types';
import { buildArtifactManifest } from '../../core/files/artifacts/build-artifact-manifest';
import { runPartHashes } from '../../core/files/artifacts/run-part-hashes';
import { buildFileMetadata } from '../../core/files/read-file-metadata';
import type { SnapshotIdentity } from '../../core/life/saved-memory/snapshot-meta';
import { encodeSnapshotMeta } from '../../core/life/saved-memory/snapshot-meta';
import { buildRefused } from '../../core/tables/refused';
import type { Json } from '../../core/tables/types';
import { buildTicketHeader } from '../../features/moves/peers/build-ticket-header';
import { signPeerAnswer } from '../../features/moves/peers/sign-peer-answer';
import { signPeerRequest } from '../../features/moves/peers/sign-peer-request';
import { signPeerStream } from '../../features/moves/peers/sign-peer-stream';
import { streamDiskDelta } from '../../vm/storage/stream-disk-delta';
import { buildMockGuestLink } from '../vm/build-mock-guest-link';
import { createStubPeerHost } from './create-stub-peer-host';

export const STUB_SOURCE_PEER = '100.100.0.1';
export const STUB_SOURCE_URL = `http://${STUB_SOURCE_PEER}:7070`;

// the peer URL of the host that the imp goes to, which its answers are signed for
export const STUB_TARGET_URL = 'http://100.100.0.2:7070';
const MIB = 1024 ** 2;
const DISK_BYTES = 2 * MIB;
const CREATED_AT_MS = Date.UTC(2026, 9, 1);

export interface StubMoveSourceOptions {
  // null for an imp that moves stopped, and the identity that its memory was saved with otherwise
  readonly memory: SnapshotIdentity | null;

  // the bytes of the system drive that the memory names
  readonly systemDrive?: string;
  readonly grants?: readonly string[];

  // the source gives the move up before the target asks for the imp
  readonly isGivenUp?: boolean;
}

interface StubSourceState {
  phase: 'offered' | 'moved' | 'removed' | 'aborted';

  // the grants that the imp has now, which the hand-over names
  grants: readonly string[];

  // the calls that this host took, in order
  readonly calls: string[];

  // what the target said that it left behind
  left: Json;
}

interface StubSourceHooks {
  beforeAccept?: () => Promise<void>;
  beforeBlob?: (signal: AbortSignal) => Promise<void>;

  // what the hand-over says that the imp still has
  rights?: Json;
}

export type StubMoveSource = Awaited<ReturnType<typeof createStubMoveSource>>;

// A host that offers the imp `dev`, with two checkpoints, over the real signed calls. Its disk
// starts with C, and those of the checkpoints `v1` and `v2` with A and B.
export async function createStubMoveSource(
  stack: Readonly<AsyncDisposableStack>,
  options: StubMoveSourceOptions,
) {
  const directory = await mkdtemp(join(tmpdir(), 'stub-move-source-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  const host = await createStubPeerHost();

  const ticket = randomUUID();
  const impID = randomUUID();

  const blobs = new Map<string, Uint8Array>();

  const addBlob = (bytes: Uint8Array) => {
    const digest = `sha256:${new Bun.CryptoHasher('sha256').update(bytes).digest('hex')}`;

    blobs.set(digest, bytes);

    return { digest, bytes: bytes.byteLength };
  };

  const addDelta = async (base: string | null, current: string) => {
    const chunks = await Array.fromAsync(streamDiskDelta(base, current));

    return addBlob(Buffer.concat(chunks));
  };

  const addFiles = async (
    letter: string,
    base: string | null,
    kind: 'checkpoint' | 'move-disk',
  ) => {
    const path = join(directory, letter);
    const bytes = Buffer.alloc(DISK_BYTES);

    bytes.write(letter, 0);

    // only the first disk holds data here, so the second one sends a run of zeros
    if (base === null) {
      bytes.fill(7, MIB, MIB + 65_536);
    }

    await writeFile(path, bytes);

    const origin = kind === 'checkpoint' ? impID : null;
    const digest = kind === 'checkpoint' ? await deriveSavedDigest(path, impID) : null;
    const basePath = base === null ? null : join(directory, base);

    const blob = await addDelta(basePath, path);

    return {
      id: `cp-${randomUUID()}`,
      kind,
      origin,
      wasPending: false,
      diskBytes: DISK_BYTES,
      createdAtMs: CREATED_AT_MS,
      digest,
      memory: null,
      blobs: [blob],
    };
  };

  const first = await addFiles('A', null, 'checkpoint');
  const second = await addFiles('B', 'A', 'checkpoint');
  const own = await addFiles('C', 'B', 'move-disk');

  const addMemory = async (identity: SnapshotIdentity) => {
    const path = join(directory, 'mem');

    await writeFile(path, Buffer.alloc(MIB, 9));

    const meta = encodeSnapshotMeta({
      ...identity,
      createdAt: CREATED_AT_MS,
      memoryMib: 768,
      ramMib: 300,
    });

    return {
      files: {
        ...own,
        memory: {
          notes: z.json().parse({ meta, link: buildMockGuestLink() }),
          bytes: MIB,
        },
        blobs: [
          ...own.blobs,
          await addDelta(null, path),
          addBlob(new TextEncoder().encode('vmstate')),
        ],
      },
      systemDrive: addBlob(new TextEncoder().encode(options.systemDrive ?? 'a system drive')),
    };
  };

  const buildCopy = (grants: readonly string[]): Json => {
    const parts: CopyParts = {
      checkpoints: {
        list: [
          { files: first.id, label: 'v1' },
          { files: second.id, label: 'v2' },
        ],
        pins: 0,
      },
      grants: { grants, filteredGrants: [], scopedGrants: [] },
      'network-policy': { mode: 'box', allow: ['example.com'], networks: ['lab'] },
      leases: 0,
    };

    return exportImp('same', DEFINITION, parts).toJson();
  };

  const memory = options.memory === null ? null : await addMemory(options.memory);

  const state: StubSourceState = {
    phase: 'offered',
    grants: options.grants ?? [],
    calls: [],
    left: null,
  };

  // what a test does in place of a well-behaved source
  const hooks: StubSourceHooks = {};

  const index = {
    copy: buildCopy(state.grants),
    start: memory === null ? 'stopped' : 'sleeping',
    files: [first, second, memory?.files ?? own],
    systemDrive: memory?.systemDrive ?? null,
  };

  const acceptMove = (): Json => {
    if (state.phase === 'offered') {
      state.phase = options.isGivenUp === true ? 'aborted' : 'moved';
    }

    return state.phase === 'aborted'
      ? { kind: 'aborted', why: { code: 'CONFLICT', message: 'dev changed while it moved' } }
      : { kind: 'moved', rights: hooks.rights ?? buildCopy(state.grants) };
  };

  const readAnswer = (name: string, ask: unknown): Json => {
    state.calls.push(name);

    return match(name)
      .returnType<Json>()
      .with('/move/accept', acceptMove)
      .with('/move/done', () => {
        invariant(state.phase !== 'aborted', 'the target has an imp that this host kept');

        state.phase = 'removed';
        state.left = z.object({ left: z.json() }).parse(ask).left;

        return { kind: 'heard' };
      })
      .with('/move/drop', () => {
        invariant(state.phase !== 'moved', 'the target dropped an imp that this host handed over');

        state.phase = 'aborted';

        return { kind: 'heard' };
      })
      .otherwise(() => {
        throw new Error(`the target called ${name}`);
      });
  };

  const respond = async (request: Request): Promise<Response> => {
    const pathname = new URL(request.url).pathname;

    const asked = {
      method: request.method,
      targetUri: request.url,
      headers: request.headers,
    };

    if (request.method === 'GET' && state.phase === 'aborted') {
      const refused = buildRefused('CONFLICT', 'the source gave the move up');

      return signPeerAnswer(host.signer, asked, Response.json(refused, { status: 409 }));
    }

    const hex = /^\/move\/set\/blob\/(?<hex>[a-f\d]{64})$/u.exec(pathname)?.groups?.['hex'];

    if (hex !== undefined) {
      await hooks.beforeBlob?.(request.signal);

      const bytes = blobs.get(`sha256:${hex}`);

      invariant(bytes, `the target read a blob that the index lacks: ${hex}`);

      const range = /^bytes=(?<from>\d+)-$/u.exec(request.headers.get('range') ?? '');
      const from = Number(range?.groups?.['from'] ?? '0');

      const body = new Response(bytes.slice(from), { status: range === null ? 200 : 206 });

      return signPeerStream(host.signer, asked, body, hex);
    }

    if (pathname === '/move/set/index') {
      return signPeerAnswer(host.signer, asked, Response.json(index));
    }

    const text = await request.text();

    if (pathname === '/move/accept') {
      await hooks.beforeAccept?.();
    }

    const answer = readAnswer(pathname, JSON.parse(text));

    return signPeerAnswer(host.signer, asked, Response.json(answer));
  };

  const buildCall = (name: string, ask: Json): Request => {
    const url = `${STUB_TARGET_URL}/move/${name}`;

    const bytes = new TextEncoder().encode(JSON.stringify(ask));

    const headers = signPeerRequest(host.signer, {
      url,
      headers: { 'content-type': 'application/json', ...buildTicketHeader(ticket) },
      bytes,
    });

    return new Request(url, { method: 'POST', headers, body: bytes });
  };

  const wanted = { name: DEFINITION.name, project: null, servicePorts: DEFINITION.servicePorts };

  return {
    key: host.key,
    issuer: host.issuer,
    ticket,
    impID,
    checkpointIDs: [first.id, second.id],
    state,
    hooks,
    index,
    blobs,
    respond,
    buildCall,
    buildOpen: (): Request => buildCall('open', { ticket, impID, wanted, bytes: 4 * DISK_BYTES }),
    buildCheck: (): Request => buildCall('check', { wanted, bytes: 4 * DISK_BYTES }),
  };
}

const DEFINITION = {
  name: 'dev',
  project: null,
  owner: null,
  labels: { tier: 'green' },
  imageName: 'base',
  imageDigest: `sha256:${'d'.repeat(64)}`,
  vcpus: 3,
  memoryMib: 768,
  maxMemoryMib: 1536,
  cpuLimit: 1.5,
  cpuWeight: 250,
  diskBytes: DISK_BYTES,
  httpPort: 3456,
  servicePorts: { docs: 4321 },
  isBackedUp: false,
  needsNewIdentity: false,
  needsDiskGrow: false,
  coldBoots: [],
};

// the digest that a host gives the saved files of an imp's checkpoint
async function deriveSavedDigest(path: string, origin: string): Promise<string> {
  const [hash] = await runPartHashes([path], new AbortController().signal, runCommand);

  invariant(hash, 'one file has one hash');

  return buildArtifactManifest({
    kind: 'checkpoint',
    parentDigest: null,
    meta: buildFileMetadata(null, { origin, wasPending: false }),
    parts: [{ part: 'disk', ...hash }],
  }).digest;
}
