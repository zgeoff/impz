// What every journey on `local` runs, so a change to any of it runs only the smoke journeys. Name
// each package folder, never a glob over every package. When you can't tell whether a journey
// reaches a path, add it here: a missed feature costs more than a journey.
export const corePaths = [
  // the `local` target's app, which boots impd on stand-in VMs
  'packages/testing/**',

  // the oRPC contract that every action and every MCP tool calls impd through
  'packages/api/**',

  // the client that every action, and impd's MCP route, sends its calls with
  'packages/client/**',

  // the CLI, which `bun verify up` runs to log in and to start `impz events` before any journey
  'packages/cli/**',

  // the operations and reconcilers that run each create and destroy
  'packages/durable/**',

  // impd's side of the guest agent's protocol, which every start loads
  'packages/agent-protocol/**',

  // the local files tar that impd loads for an image build, which you can't trace to one journey
  'packages/local-tar/**',

  // the helpers that every package imports
  'packages/shared/**',

  // impd's entry and config
  'packages/daemon/src/*.ts',

  // the layers that create, list, sleep and destroy an imp, with the start that wires them; the
  // parts that only a real VM runs sit here too, because the stand-in VMs run impd's VM layer
  'packages/daemon/src/{host-net,imp-ops,impd,imps,network,vm}/**',

  // the host architecture, which config and every image create read, the database, the audit log, the errors, the HTTP helpers, the event log that each create
  // writes, and the event stream that `impz events` reads from the start of each run
  'packages/daemon/src/platform/{arch,audit,db,errors,host,http,principal,process,secrets,telemetry}/**',
  'packages/daemon/src/platform/events/{build-cursor-event,create-event-check,event-bus,open-event-stream,pick-stream-start,read-is-accepted}.ts',

  // the root token that every action signs in with, and the access rules every call passes
  'packages/daemon/src/identity/*.ts',
  'packages/daemon/src/identity/auth/**',
  'packages/daemon/src/identity/trust/**',

  // the API app and its router, the imp routes that every journey calls, and the other routes,
  // which start-up loads and no journey can be traced away from
  'packages/daemon/src/surface/{build-api-listen-options,build-audit-routes,build-caller-imps,find-imp-refusal,get-raw-socket,is-long-rpc-path,read-api-event,read-buffered-amount,read-error-code,read-host-info,procedure-access,read-audit-filter,read-changed-imps,read-imp-allowed,read-imp-sight,read-logged-imps,read-placement,require-call-access,require-network-scope,require-resolved-imp,require-template-source,require-named-imp,surface-config,error-status-map,to-internal-error,to-orpc-error,with-internal-errors,with-retry-after}.ts',
  'packages/daemon/src/surface/create-{app,audit-routes,backup-routes,checkpoint-routes,dashboard-routes,event-routes,exec-routes,exec-sockets,file-routes,grant-routes,host-routes,identity-routes,imp-routes,implementer,lease-routes,move-routes,network-routes,router,secret-routes,service-routes,session-routes,socket-registry,system-routes,token-routes,tunnel-socket-route}.ts',
  'packages/daemon/src/surface/{auth,dashboard,exec,images,moves,ssh}/**',

  // the launcher that runs this checkout's CLI, and the repo root it finds
  'scripts/impz',
  'scripts/lib/repo-root.ts',
] as const;
