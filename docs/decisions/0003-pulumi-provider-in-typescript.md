# 0003: The Pulumi provider is written in TypeScript

- Date: 2026-12-03
- Decided by: the owner
- Status: decided

## Decision

Build `impz` as a native Pulumi provider in TypeScript. Use `@impz/client` to call impd. Generate
the Pulumi schema from the Zod schemas in imp's API contract.

## Why

- We use the same client in the provider and the CLI to maintain one control API. We generate the
  Pulumi schema from the API contract to define shared types once.
- Users of a native provider can import existing resources, refresh their state and use the provider
  from multiple Pulumi languages.

## Rejected alternatives

| Option                                                    | Why not                                                                                                                                                                                                                                          |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A native Go provider with a client generated from OpenAPI | We would have to maintain a second control API alongside the RPC API and keep both compatible.                                                                                                                                                   |
| A dynamic provider in TypeScript                          | As of 2026-12, users cannot import existing resources, use the dynamic provider from another language or use it with pnpm. [Pulumi's dynamic provider limits](https://www.pulumi.com/docs/iac/concepts/providers/dynamic-providers/#limitations) |
| A component that runs `impz` commands                     | We would have to give Pulumi a separate way to read live resource state during refresh.                                                                                                                                                          |
