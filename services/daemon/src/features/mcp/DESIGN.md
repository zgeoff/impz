# MCP

impd serves the tools of `libs/mcp` to an agent at `/mcp`. The
[MCP design](../../../../../docs/design/features/mcp.md) defines the tools and what they promise.

A tool calls the public API as its caller, through the published client and without leaving the
process. The API server checks and audits each of those calls as it does a call from outside, so no
access rule is written here.

One route answers on both listeners. It refuses a page of another origin first, and only then asks
access who calls, so such a page can't learn whether a credential works. A tool call can outlive its
client, so the route tells the server when its work ends, and the public listener keeps the call's
place until then.

Both listeners share the sessions and commands, and each belongs to the caller that started it. They
share the host's limits too, so many busy clients of the public port can push out an API caller's
idle session or a finished command's output. The caller sees it, and looks in the imp again.

When impd stops, each waiting tool answers with what it has before the sessions and commands end. A
tool that can't answer early, such as a checkpoint, holds them up only for a short time. Sessions,
commands and their output stay in memory. A restart loses them, and a change that a tool started
goes on.
