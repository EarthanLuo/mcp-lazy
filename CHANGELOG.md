# Changelog

## 0.2.0 — Unreleased

This pre-1.0 minor release changes command behavior, configuration acceptance and result metadata. It targets Pi 1.12.0. See the [trial and migration guide](README.md).

### Before upgrading

- Install the locked runtime dependency with `npm ci --ignore-scripts`. The public `@earendil-works/pi-mcp` client is pinned to 1.12.0. No probing other Pi installations. Node 22.19+ is required. Earlier Pi hosts are not verified.
- `/mcp` always opens the root menu. Positional `status`, `tools`, `describe`, `call` and `stop` arguments are ignored, never dispatched. Use the menu or the existing model tool actions `list`, `tools`, `describe`, `call`, `stop`. Explicit `tools` refreshes discovery. `connect` and `refresh` are not model actions.
- The menu starts read-only. For direct human operations start Pi with `MCP_LAZY_MENU_LIVE=1` only if bypassing model-only hooks is acceptable. Live actions still require a trusted project and an active `mcp` gateway. `PI_SUBAGENT_CHILD=1` disables operator and tool access in that process.
- Move a bare `.mcp.json` to the protected project `.pi/mcp.json` or opt into merging it with `"includeDotMcp": true` in the latter. Broken project files no longer fall through to a different server. Override only `enabled`, `timeout` and `description`; a globally disabled definition cannot be re-enabled by an override.
- Replace `!command` values. Put `${VAR}` templates in trusted global `env` or `headers`, not project definitions. Check the reduced stdio environment, timeout range, supported protocols, names and HTTPS/loopback restriction. Unsupported permission fields, mixed transports, OAuth, legacy SSE and HTTP redirects are rejected rather than silently approximated.
- Pi 1.12.0 can replace the built-in via early command registration. An existing `-builtin:mcp` exclusion is still supported. This gateway does not consume dynamic `pi.registerMcpServer()` registrations. The separate Pi shell MCP CLI is unchanged.

### Behavior and reliability

- Separate local status, handshake, discovery, cached schema browsing, confirmed calls and stop. Share startup and discovery work, not calls. Invalidate snapshots on notifications, explicit refresh and HTTP expiry. Guard old menu selections, late responses and changes to active tool permissions.
- Apply per-phase deadlines, bounded catalogs and concurrency, independent waiter cancellation, response stream cleanup and shared shutdown. Release live connections on branch changes, reload and session teardown. Report incomplete closure without starting another instance in the same pool.
- Prevent client-level continuations and transparent HTTP call resubmissions. Never retry an operation to recover a result. A lost response after dispatch is an unknown remote outcome, not permission to repeat it.
- Preserve supported images and structured fallback data, sanitize terminal controls, count omissions, distinguish empty errors from missing outcomes, and apply one UTF-8 budget across text blocks. Menu previews no longer write overflow files. Set `MCP_LAZY_NO_SAVE=1` to disable model overflow files too.
- Use versioned, bounded tool `details` without duplicated payloads or absolute paths. A saved path can still appear in model result text. Render old and new evidence without live I/O.
- Add simulated stdio and loopback HTTP regressions, an isolated Windows ConPTY Pi smoke test, screenshots, design notes and a developer guide.

## 0.1.0

Initial project-selected lazy MCP gateway with positional commands, tool schema descriptions and bounded text output with temporary files.
