# 0003: The Pulumi provider is written in TypeScript

- Date: 2026-12-03
- Decided by: the owner
- Status: decided

## Decision

`impz` is a native Pulumi provider in TypeScript. The provider calls impd through `@impz/client`. We
generate the Pulumi schema from the Zod schemas in imp's API contract.

## Why

- We use the same client in the provider and the CLI to maintain one control API. We define types,
  input validation and error codes in the shared API contract. The provider's type check catches
  incompatible type changes in that contract.
- Users can import existing resources and refresh their state. Pulumi can generate an SDK from the
  provider's schema for any supported language.
  [Pulumi's package schema reference](https://www.pulumi.com/docs/iac/guides/building-extending/packages/schema/)

## Rejected alternatives

| Option                                                    | Why not                                                                                                                                                                                                                                          |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A native Go provider with a client generated from OpenAPI | We would have to maintain a second control API alongside the RPC API and keep both compatible.                                                                                                                                                   |
| A dynamic provider in TypeScript                          | As of 2026-12, users cannot import existing resources, use the dynamic provider from another language or use it with pnpm. [Pulumi's dynamic provider limits](https://www.pulumi.com/docs/iac/concepts/providers/dynamic-providers/#limitations) |
| A component that runs `impz` commands                     | Pulumi would need a separate way to read live state. The component would pipe stored secret values to `impz secret add` on standard input.                                                                                                       |
