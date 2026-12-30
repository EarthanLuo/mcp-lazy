# mcp-lazy

**See which MCP servers a Pi project can use, then start only the one you need.**

Suppose you want to try a local echo tool without launching every server in your global configuration. Open `/mcp`. The project below selected just `echo-fixture`. It is still stopped. Opening a row or viewing status does not start a process, contact a server or prompt a model.

![Pi lists one selected, stopped echo server and a View status option](assets/mcp-servers.png)

## Try the echo server without a model

Use a local checkout of **0.2.0**. This revision is not an npm release. Tested with Pi **1.12.0**, Node **22.24.0**, npm **10.9.9** and Windows 10 x64. Node 22.19+ is required. Other hosts and platforms have not been verified.

**The menu is read-only by default.** Pi 1.12 commands do not go through model `tool_call` and `tool_result` hooks. Set `MCP_LAZY_MENU_LIVE=1` only when you want the operator to make direct connections, discover tools, call them or stop a server. Project JSON cannot enable this. The model tool is independent: it remains subject to Pi's active tool set and hooks, not the human confirmation dialog.

From the checkout root in Bash or Git Bash, create a fresh demo project and a private Pi configuration for this trial. The only server runs the included [echo fixture](test/fixtures/echo.mjs) with your Node executable. No API key is needed.

```bash
npm ci --ignore-scripts
repo=$(node -p 'process.cwd()')
demo=$(mktemp -d)
node -e '
  const fs = require("node:fs"), path = require("node:path");
  const dir = path.join(process.argv[1], ".pi");
  fs.mkdirSync(dir);
  const echo = { command: process.execPath, args: [path.resolve("test/fixtures/echo.mjs")], description: "Echo text locally." };
  fs.writeFileSync(path.join(dir, "mcp.json"), JSON.stringify({ mcpServers: { "echo-fixture": echo } }), { flag: "wx" });
' "$demo"
(cd "$demo" && MCP_LAZY_MENU_LIVE=1 pi --offline -ne -e "$repo" --agent-dir "$demo/agent")
```

Review the generated `.pi/mcp.json` and trust **only this demo** if prompted. `-ne` disables other extensions for this run; the explicit `-e` still loads this checkout. The demo directory is left at `$demo`.

1. Open `/mcp` → `echo-fixture` → **Connect**. This starts the process and completes the handshake, without listing any tools.
2. Choose **Discover tools**. You should see two cached tools. Press Enter on `echo`, then **View schema** to check the required `text` field.
3. Go back with Esc. Choose **Call tool**, enter `{"text":"hello"}`, review the target and select **Send call**. Expect `echo: hello`. Enter on the default **Cancel** sends nothing.
4. Back at the server, **Browse cached tools** is local. **Refresh tools** requests a new list. **Stop server** requires confirmation and interrupts outstanding calls. Esc at the root exits the menu; `/quit` exits Pi.

![The cached tool picker shows echo with a required string and empty_error with no arguments](assets/mcp-tools.png)

Both images are crops of real Pi 1.12.0 dark-theme terminal cells, captured via Windows ConPTY with the live menu enabled, a synthetic server and a simulated provider. The menu actions themselves sent no model requests.

## Keep it installed

From the checkout root, after installing dependencies:

```bash
pi install ./
```

This registers a local package in Pi settings. Keep the checkout in place. If already registered, do not add it a second time. Start Pi in your project, or use `/reload` after changing an installed checkout or its configuration. Restart Pi to change process environment flags. Re-run `npm ci --ignore-scripts` after dependency changes.

On Pi 1.12.0, registering `/mcp` at extension load replaces Pi's built-in MCP extension automatically. For a fail-closed setup if this package ever fails to load, also include `"-builtin:mcp"` in the existing `extensions` array in Pi settings. Do not enable a competing `/mcp` or force the built-in back on. `--no-mcp` disables **only the built-in**, not this package. The separate shell command `pi mcp` is not routed through this gateway.

## Choose servers for a project

A global `<agentDir>/mcp.json` can define a reusable `mcpServers` map. None of those servers is selected by default. In a **trusted** project, put this in `.pi/mcp.json` to select an existing global `echo-fixture`:

```json
{ "servers": ["echo-fixture"] }
```

Alternatively, define the server directly in that project's `mcpServers`, like the demo. A complete definition replaces a global one. An entry with only `enabled`, `timeout` or `description` selects and overrides the global definition; it cannot re-enable a globally disabled server. A disabled or invalid project entry never falls back to a same-named global server. **View status** explains selection errors without printing raw config or stderr.

**Upgrading from 0.1.0:** a bare `.mcp.json` does not trigger Pi's project trust prompt. Move the selection to `.pi/mcp.json`, or explicitly add `"includeDotMcp": true` there after reviewing the legacy file. With that opt-in, `.mcp.json` is read first, `.pi/mcp.json` replaces same-named entries, and `servers` arrays are unioned. A malformed selected project file blocks selection. Untrusted projects expose nothing. Old `/mcp call …` and other command arguments now just open the root menu; they never execute.

## Ask the model instead

With a model configured, try:

> Use `mcp` with `action: list` to show the selected servers and their states. Do not connect, discover tools or call anything.

Then, in the demo project or one with the same fixture:

> Use `mcp` to describe `echo` on `echo-fixture`. If it accepts a string `text`, call it once with `{"text":"hello"}`. Report the response and stop the server. Do not retry a failed or uncertain call.

The model sees one gateway, not a tool per server. `list` is local; `tools` requests a current catalog; `describe` uses a valid snapshot or discovers one; `call` checks the advertised name and arguments before dispatch; `stop` disconnects. Only the selected server can start. Headless sessions can use the tool; `/mcp` needs the main interactive TUI. A marked `PI_SUBAGENT_CHILD=1` process gets neither a callable gateway nor an operator menu.

## What runs and what persists?

- **Trust matters.** Stdio commands run with your OS permissions and receive the workspace root. They are not sandboxed. HTTP receives requests and configured headers, not a workspace root capability. Discovery may itself start code, contact a service or cost money. Tools can change remote data. Treat returned text and schemas as untrusted input.
- **A timeout is not an undo.** Esc can cancel waiting, not reverse a dispatched call. If the outcome is unknown, inspect the destination before deciding whether to repeat anything. The gateway does not replay calls to reconnect, recover output or display history.
- **Model calls are recorded.** Arguments, returned text, supported images and any temporary path may enter Pi sessions and model context. Do not put secrets in tool arguments, descriptions or returned data. The menu does not send drafts or results to the model or write its previews to disk.
- **Large model results:** text is limited to 20 KiB, keeping the head and tail. By default the full normalized text is written once to a unique `pi-mcp-lazy-*` directory under the OS temp directory. It can contain sensitive data and remains until separately removed. Set `MCP_LAZY_NO_SAVE=1` before launch to disable this. Images are never written by the overflow writer. Saving failures produce a notice, not another call. Menu previews are limited to 4,000 bytes.
- **History is evidence, not execution.** Expand recorded tool rows with Pi's tool expansion shortcut (default Ctrl+O). This never reads an overflow file or queries a server. Tree navigation, reload, session replacement and exit close live connections. Nothing reconnects just because a record is visible.

<details>
<summary>Good to know: supported configuration and limits</summary>

- Stdio: `command`, optional string `args` array, `cwd`, and string-valued `env`. `~` at the start of a path is supported. Child processes inherit a small platform environment, not all of Pi's variables.
- Streamable HTTP: `url`, optional string-valued `headers`, HTTPS except for loopback HTTP. No URL userinfo, redirects, legacy SSE transport, OAuth, `!command` expansion or permission/exposure fields. `${VAR}` in headers or env is allowed only in global definitions and resolved at connection time. Never commit secret values.
- Protocol: `auto` (default) or `2026-07-28`. `timeout` is in seconds per phase, 0.001–3600, default 60. There is no background HTTP subscription; HTTP snapshots expire after 60 seconds. Choose Refresh for a new snapshot sooner. A stale menu selection must be reviewed again.
- Up to 1 MiB per config file, 16 live servers, 32 operations per server, 2,048 tools / 4 MiB per catalog and 256 KiB per argument object. Server names use 1–128 ASCII letters, digits, `_` or `-`; tool names may also contain `.`.
- Up to four PNG, JPEG, GIF or WebP images within 4 MiB of combined base64. Header and dimension checks are not full image decoding. Omitted blocks are counted. The TUI uses image placeholders.
- This is a project gateway, not a full replacement for Pi's dynamic MCP registration, resources, prompts or authentication flows. See the [migration notes](CHANGELOG.md) before switching.

</details>

[Design](PHILOSOPHY.md) · [Development and verification](DEVELOPMENT.md) · [Changelog](CHANGELOG.md) · [Issues](https://github.com/EarthanLuo/mcp-lazy/issues)
