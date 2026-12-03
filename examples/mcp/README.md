# MCP clients

Install the package in the application project, then launch the client from that project's root with Node 24 or newer on PATH. To install from a checkout, run `npm pack` in the engine repository and `npm install /path/to/universal-local-memory-0.4.0.tgz` in the application. The templates invoke Node directly on Windows, macOS and Linux.

| Client | Copy the configuration | Check the connection |
| --- | --- | --- |
| Claude Code | Copy [claude-code.json](claude-code.json) to `.mcp.json` at the project root. | Run `claude mcp get local-memory`. [Claude Code docs](https://code.claude.com/docs/en/mcp) |
| Codex | Add [codex.toml](codex.toml) to the project's `.codex/config.toml` or your `~/.codex/config.toml`. | Run `codex mcp list`. [Codex docs](https://developers.openai.com/codex/mcp/) |
| Cursor | Copy [cursor.json](cursor.json) to `.cursor/mcp.json`. | Open Cursor settings and check the MCP server status. [Cursor docs](https://cursor.com/guides/coding-agent-mcp) |

When using a global config or a client that starts servers in another directory, set absolute paths for the script and `MEMORY_DB`. In a source checkout, the script is `src/mcp/server.mjs`. The default database is `.cache/universal-memory.sqlite` relative to the server's working directory. Setting `MEMORY_DB=:memory:` makes the session ephemeral.

The host sets `MEMORY_NAMESPACE` (default `default`), `MEMORY_PRINCIPAL` (anonymous by default), and `MEMORY_BRANCH` (default `main`). Each caller can select branches in its namespace. Set a principal to read private events shared with that identity.

`tools/list` returns two pages. Follow `result.nextCursor` by sending it as `params.cursor`. The first page lists ingest, recall, reflect, expand, consolidate, branch and feedback. The second lists invalidate, timeline and stats. All ten tools use the `memory_` prefix. [MCP pagination](https://modelcontextprotocol.io/specification/2025-11-25/server/utilities/pagination)
