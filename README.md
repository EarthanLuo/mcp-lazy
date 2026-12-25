# mcp-lazy

A Pi 1.10 extension that replaces built-in MCP loading with a lazy MCP gateway. It starts no MCP server at session start. Each trusted project exposes only the servers it selects, and a server connects on first use. `settings.json` disables `builtin:mcp`.

## Behavior

- Session start never starts an MCP server.
- A trusted project exposes only the servers its project config defines or selects. Unselected servers in the global `mcp.json` stay hidden.
- A server connects on first use and keeps the connection until `stop` or session shutdown.
- An untrusted project ignores project config, exposes zero servers, and reports a note in the status output.

## Configuration

The global file is `<agentDir>/mcp.json`. Its `mcpServers` map defines servers, and none of them are exposed by default.

The loader reads project files only for a trusted project: `<cwd>/.mcp.json`, then `<cwd>/.pi/mcp.json`. A later file replaces an earlier entry with the same name.

A project can select a global server in two ways:

- The top-level `"servers": ["name", ...]` array. Project files union the array in order.
- An entry in `mcpServers` with override fields only, with no `command`, `url`, or `type`, such as `{ "enabled": true, "timeout": 30 }`. The loader merges it with the global entry as `{...global, ...override}` and selects that server. A missing global target reports an error.

A project `mcpServers` entry with `command` or `url` defines a project server and replaces a global server with the same name. Entries with `enabled: false` are dropped after merging. `env` and `headers` values support `${VAR}` expansion and whole-value `!command`. A missing variable reports an error. `command`, `args`, and `cwd` support `~`. The loader records invalid entries in `errors`, skips them, and keeps valid siblings. It ignores missing files, reports JSON parse and shape errors, and strips a UTF-8 BOM.

## Tools and command

- `mcp` tool: `list` shows status without starting a server; `tools` lists one server's tools with compact parameter signatures; `describe` shows one tool's full description, annotations, and `inputSchema`; `call` calls a tool with a JSON object argument; `stop` closes one server. `tools` and `describe` start only the selected server on demand, reuse the cached connection, and `describe` never invokes the target tool.
- `/mcp` command: no argument or `status`; `tools <server>`; `describe <server> <tool>`; `call <server> <tool> [json-args]`; `stop <server>`.
- Large text returned to the model is limited to 20 KB total (headers, middle marker, footer, and temp path included). The head and tail are kept on UTF-8 code point boundaries. When truncated, the full text is saved in a private, uniquely named temp directory (`pi-mcp-lazy-*`, owner-only permissions) whose path appears in the result; if saving fails, the result degrades to a notice instead of failing. Images are passed through unchanged and are never truncated or written to the temp file.
- `call` limits all text blocks together, including `structuredContent` fallback text and error results, and never replays the tool call to recover output. Tool result `details` keep only small metadata, counts, and truncation paths, not the full text. When `list` or `tools` is truncated, its details replace full server descriptions/errors or the full tool name list with concise counts.
- `/mcp` command previews are limited to 4000 bytes total with the same UTF-8-safe truncation and temp-file fallback for truncated previews.

## Files

| File | Role |
| --- | --- |
| `index.ts` | Pi extension shell with the `/mcp` command, the `mcp` tool, and session handlers. |
| `src/types.ts` | Shared types. |
| `src/config.ts` | Synchronous config loader and selection rules with no Pi dependency. |
| `src/format.ts` | Compact tool signatures, tool/describe/status formatting, and truncation-safe description helpers. |
| `src/gateway.ts` | MCP tool action executor: lazy server access, result conversion, text limits, and safe metadata. |
| `src/output.ts` | UTF-8-safe middle truncation, total output byte budgets, degraded notices, and secure temp-file saving. |
| `src/pi-mcp.ts` | Dynamic loader for `@earendil-works/pi-mcp` from the Pi install. |
| `src/pool.ts` | Lazy connection pool for state, start, tool calls, stop, and shutdown. |
| `test/*.test.ts` | Config rules, pure truncation/format boundaries, lazy start and fake stdio gateway coverage, and real `aoci` check. |

## Tests

```bash
npm test
```

`test/aoci.test.ts` needs `MCP_LAZY_TEST_REPO` (a repo containing `.aoci` state) and `MCP_LAZY_TEST_AOCI_BIN` (path to the `aoci` binary). The test is skipped when either variable is unset or its path does not exist. The other tests use local temp workspaces and simulated stdio MCP servers; they do not require network access or change any Pi settings.
