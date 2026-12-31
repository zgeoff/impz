# MCP

impd serves the tools of `libs/mcp` to an agent at `/mcp`. The
[MCP design](../../../../../docs/design/features/mcp.md) defines the tools and what they promise.

A tool calls the public API as its caller, through the published client and without leaving the
process. The API server checks and audits each of those calls as it does a call from outside, so no
access rule is written here.

Sessions, commands and their output stay in memory. A restart loses them, and a change that a tool
started goes on.
