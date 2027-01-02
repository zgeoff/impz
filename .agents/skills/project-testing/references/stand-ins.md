# Stand-ins and booting impd

A stand-in replaces, in tests, a boundary that impd, its clients or its scripts cross, such as a VM
runner, a guest agent or a CLI that impd spawns. Give a new stand-in a test of its own beside it.
Before you write one, search for an existing one. Most stand-in files have the prefix `build-stub-`,
`start-stub-`, `create-stub-` or `make-stub-`, then the name of what they replace. `startTestGuest`,
MSW handler sets, temporary directories and the clock have no file with such a name, so look for
them in [Kinds of stand-in](#kinds-of-stand-in). Search for any other with this command:

```bash
find adapters apps libs services testing scripts -name node_modules -prune -o -name '*-stub-*.ts' ! -name '*.test.ts' -print | grep -i <boundary>
```

Read a stand-in's test to learn what it models and which calls it throws on.

Watch for these traps:

- A component that calls `Date.now()` itself ignores the test clock. Check before you control time,
  as [Booting impd](#booting-impd) shows.
- MSW (Mock Service Worker) answers only a `fetch` from the test process to a remote origin. It
  passes a `fetch` to loopback or a unix socket through, and never sees any other call. Use a real
  server for each of those, as [Kinds of stand-in](#kinds-of-stand-in) lists.
- Bun's idle timeouts end a silent request seconds later than the setting suggests. For the numbers,
  see [Bun timer and transport facts](#bun-timer-and-transport-facts).

## Contents

- [Kinds of stand-in](#kinds-of-stand-in)
- [Booting impd](#booting-impd)
- [Bun timer and transport facts](#bun-timer-and-transport-facts)
- [Broker test upstreams](#broker-test-upstreams)

## Kinds of stand-in

Choose the kind by the boundary that the code under test reaches:

- **The fake VMM**, [`buildStubVmm`](../../../../testing/testing/src/stand-in/vm/build-stub-vmm.ts),
  replaces the VM runner, which starts and drives each Firecracker, under every impd test above the
  VM layer. Script each VM step to succeed, fail, die or hang. A hung step blocks until the test
  lets it go. Before you inspect a hung step, wait until the fake's `countHungCalls()` rises.
- **The guest agent stand-in**,
  [`startTestGuest`](../../../../testing/testing/src/stand-in/vm/start-test-guest.ts), listens on an
  imp's vsock socket and speaks the agent protocol. Pass it a handler for each thing the test
  drives, such as exec or dial. It writes each answer through the generated schemas in
  `@impz/agent-protocol`, as the Go agent does. Write plain JSON only for an older agent's answer
  that leaves out a field the schema always writes.
- **Command fakes** answer a CLI that impd spawns, such as `zfs`, `nft`, `tailscale`, `restic` or
  `docker`. Each is a `build-stub-*` or `create-stub-*` file named for its CLI, such as
  [`build-stub-zfs.ts`](../../../../services/daemon/src/test-utils/vm/build-stub-zfs.ts) or
  [`create-stub-docker-cli.ts`](../../../../services/daemon/src/test-utils/services/create-stub-docker-cli.ts).
  Each one keeps a model of the state behind the CLI and records the argv it got. Assert on the
  resulting state, and on the argv only when the argv is the contract.
- **Real servers on loopback or a unix socket** answer a call that MSW passes through or can't see:
  a `fetch` to loopback, and a call over a unix socket, from a `node:http` client, over a WebSocket,
  with real TLS checks or from a child process. Each is a `start-stub-*` file; search for the
  service's name with the command above before you write one. When a server returns the calls it
  doesn't model, such as the `unexpected` list of
  [`startStubAcmeServer`](../../../../services/daemon/src/test-utils/features/start-stub-acme-server.ts),
  assert that list empty in each test that uses the server.
- **MSW handler sets** replace a remote HTTP API that impd calls at its real origin, such as
  Tailscale, Cloudflare or an OAuth token endpoint. Build the set in the test and register it there;
  the preload drops it after the test.
- **Temporary directories** replace `/proc`, `/sys` and the cgroup tree. Their readers take a root
  path from the caller.
- **Timer stand-ins** fire only when the test says so. In a test of one component without impd, use
  `createFakeClock` from `@zgeoff/testing/clock` for its clock, and `buildStubRepeat` or
  `buildStubTickerTimer` for its timer. A test that boots impd uses the harness's clock, as
  [Booting impd](#booting-impd) shows.
- **Version-skew proxies** wrap a real impd's answers and drop or add fields or events, to check
  behaviour against an older or a newer impd. Each is a `make-stub-*` file named for the version it
  plays, such as
  [`makeStubImpdWithNewReason`](../../../../adapters/client/src/test-utils/make-stub-impd-with-new-reason.ts)
  or
  [`makeStubImpdWithoutFeature`](../../../../adapters/client/src/test-utils/make-stub-impd-without-feature.ts).
- **Stub binaries on a temporary `PATH`** replace the commands that the shell scripts in `scripts/`
  and `deploy/` run. Each stub logs its calls to one file and answers from a script that the test
  gives it.

impd shrinks a guest's memory by unplugging memory from it. These stand-ins model an unplug, and
each applies it at a different time. Pick the one whose timing the code under test expects:

- the fake VMM applies the unplug when the request arrives;
- `buildStubGuestMemory`, used by
  [`memory-controller.test.ts`](../../../../services/daemon/src/core/host-memory/elastic/memory-controller.test.ts),
  returns the new size on the next read;
- `buildStubElasticGuest`, used by
  [`shrink-guest.test.ts`](../../../../services/daemon/src/core/host-memory/elastic/shrink-guest.test.ts),
  unplugs one step on each read.

## Booting impd

[`createImpd`](../../../../services/daemon/src/impd/create-impd.ts) builds impd from its config and
its boundaries; `start-impd.ts` calls it in production. Tests call it through
[`startTestImpd`](../../../../testing/testing/src/stand-in/start-test-impd.ts), which
`@impz/testing/stand-in/start-test-impd` exports. `startTestImpd` runs every startup step that
production runs, opens the API, the broker and the wake proxy on free ports, and passes a stand-in
for each host boundary.

- Send RPCs through the `client` it returns, which holds the root token, or through the real client
  to its `url`.
- Replace a boundary through its `boundaries` option, typed by `ImpdBoundaries`. A key you pass
  replaces the harness's default for that key, and a group such as `broker` or `egress` merges over
  its defaults. The harness sets some keys itself, such as `clock`, `storage`, `vms`, `netns` and
  `tickerTimer`, and ignores yours.
- Run a periodic check yourself: the harness starts no ticker on its own. Fire a ticker through
  `tickers`, or call the check, such as `impd.idle.runCheck()` for idle sleep.
- Move time with `advance`. To start from a fixed time, pass `frozenClockMs`, and then you can also
  call `setClock`.
- Restart impd over the same database and VMs, as a crash leaves them, with `restartImpd`.
- Hold a VM step through the fake VMM, which the harness returns as `fake`.
- Read `rpcFailures` for each RPC that failed in the test. The harness also prints each one to the
  test log.

A component follows the harness's clock only when impd passes it the `clock` boundary. The broker's
clock is the wall clock unless you pass `brokerNow`. A component that calls `Date.now()` itself
stays on the wall clock, and a test can't move its time. Before you control time in a test, check
which kind the code under test is:

```bash
grep -rnw "clock" services/daemon/src/impd --include='*.ts' | grep -v '\.test\.ts:'
grep -rlF "Date.now()" services/daemon/src --include='*.ts' | grep -v '\.test\.ts$'
```

Your component gets impd's clock when a file in the first search passes it `clock`, or a `now` taken
from `clock`, with two exceptions: the broker, above, and the core's sleep wait, below, which needs
`frozenClockMs` as well. A hit in the second on your component's file means it reads the wall clock.
In that case, give the component a `now` parameter, and pass it `clock.now` from `src/impd/`.

The core's sleep timing takes a clock of its own: the wait before it sleeps a guest that just
booted. `startTestImpd` gives that wait the harness's clock only when you pass `frozenClockMs`.
Without `frozenClockMs`, the wait runs on the wall clock.

These harnesses build on `startTestImpd`:

- **The impd pool**,
  [`createTestImpdPool`](../../../../services/daemon/src/test-utils/core/create-test-impd-pool.ts),
  lends one impd to each case of a property-based test, and removes every imp the case left before
  the next case. When a case shuts impd down, call the `retire` the case receives. The pool then
  drops that impd, and the next case boots a fresh one.
- **The move hosts**,
  [`createMoveHosts`](../../../../services/daemon/src/test-utils/features/create-move-hosts.ts),
  start a source impd and a target impd for a move. `setupMoveHosts`, in the same file, registers a
  stack itself and calls `createMoveHosts` with it. Pass a fetch hook to see every request the
  source sends to the target. The fake VMM numbers process IDs from 1001 on each host, so match the
  two hosts' VMs by imp, never by process ID.
- **The CLI's impd host**,
  [`startImpdHost`](../../../../apps/cli/src/test-utils/start-impd-host.ts), runs one real impd per
  saved host, each with its own data dir, database, port and root token, for CLI tests that switch
  between hosts.

The CLI, client and MCP tests drive a `startTestImpd` impd with the real client or the real binary.
To test a protocol fault that impd never sends, such as a cut stream or a bad frame, use a stand-in
peer when the fault is in the transport. When the fault is in the answer, call the function that
parses the answer directly.

## Bun timer and transport facts

When a test checks that a request times out, or that it survives a silence, set its timings from
these Bun behaviours:

- A Bun server with an idle timeout of 1 s ends a silent request about 4 s after its last byte. It
  ends a request with no body, and a streamed answer that stops. It never ends a request that sent a
  body and still waits for its answer.
- A child Bun with `BUN_CONFIG_HTTP_IDLE_TIMEOUT=1` ends a fetch about 8 s after the server stops
  sending. Run a client in such a child to test its keepalive.
- A Bun server on a unix socket closes a silent connection after its default idle timeout. A
  stand-in that keeps a connection silent on purpose, such as
  [`startStubSilentOrigin`](../../../../services/daemon/src/test-utils/features/start-stub-silent-origin.ts),
  sets the idle timeout to 0 behind a type assertion: Bun's types leave the option off unix servers.
- Over a unix socket, Bun's fetch replaces the Content-Length of a Blob's stream with the Blob's
  real size. To send a declared size, build the stream yourself.
- Bun's fetch fails a request whose own stream ends short of its declared Content-Length, with
  `ERR_HTTP_CONTENT_LENGTH_MISMATCH`. To test that a server refuses a body larger than its limit,
  declare the larger size, send less, and leave the stream open.

## Broker test upstreams

impd's broker forwards a guest's request for an outside host that a grant allows. When
`IMP_BROKER_TEST_UPSTREAMS` holds the path of a routing file, the broker sends each host listed in
the file to a test server. It still checks certificates, against the file's CA.

In a daemon test, pass `IMP_BROKER_TEST_UPSTREAMS` in the `env` option of `startTestImpd`, with
`IMP_SUBNET` set to a loopback range, so that a loopback address counts as a guest. For an example,
and for the file's format, see the broker proxy's test,
[`create-broker-proxy.test.ts`](../../../../services/daemon/src/features/credential-broker/proxy/create-broker-proxy.test.ts).
The dev instance and the `connectors` end-to-end suite use the same file, as the
[development runbook](../../../../docs/runbooks/development.md#end-to-end-tests) describes.
