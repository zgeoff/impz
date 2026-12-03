# 0003: The Pulumi provider is written in TypeScript

- Date: 2026-12-03
- Status: decided

## Decision

imp's Pulumi provider, `impz`, is a native Pulumi provider written in TypeScript. It calls impd
through `@impz/client`, and generates its schema from the Zod schemas in imp's API contract.

## Why

- impd serves its control API over oRPC's RPC protocol, and `@impz/client` is imp's published client
  for it. A provider on that client needs no second API on impd.
- The provider takes its types, its input checks and its error codes from the same contract that
  impd and the CLI use, so a change to a type in that contract fails the provider's type check. Its
  own inputs, such as a build's local context and the import rules, still need tests of their own.
- A native provider supports `pulumi import` and `refresh`, and its schema can generate an SDK for
  any language that Pulumi supports.

## Rejected alternatives

| Option                                                            | Why not                                                                                                                                                        |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a Go provider on `pulumi-go-provider`, with a client from OpenAPI | impd would serve an OpenAPI route beside its RPC route for every procedure, and keep both compatible; Pulumi's guidance favours Go, but the cost lands on impd |
| a dynamic provider in TypeScript                                  | a dynamic provider supports no `pulumi import`, serves only programs in its own language, and fails in a pnpm project                                          |
| a component that runs `impz` commands                             | a command has no read, so Pulumi cannot find drift, and each secret's value passes through a process's arguments or stdin                                      |

## Consequences

- The plugin runs as a JavaScript program, so a machine that runs `pulumi` needs the runtime that
  the plugin runs on. The [Pulumi provider](../design/pulumi-provider.md) design leaves Bun or Node
  to a spike.
- The provider ships at imp's release version, because `@impz/client` does.
