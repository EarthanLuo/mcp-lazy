# Developing mcp-lazy

Use the checkout with Pi 1.12.0 and Node 22.19 or newer. The production dependency lock is at the root. TypeScript and the optional Windows terminal harness have their own lock under `test/.tools` so a normal install does not need a compiler, a PTY or a canvas library. No build output is needed.

## Reproduce the checks

From the repository root, in Bash or Git Bash:

```bash
npm ci --ignore-scripts
MCP_LAZY_TEST_REPO='' MCP_LAZY_TEST_AOCI_BIN='' npm test
```

The two empty variables keep the optional external AOCI test off even if set in the parent shell. Keep `MCP_LAZY_NO_SAVE` unset for the writer tests. The rest of the suite uses synthetic data, temporary workspaces, local Node stdio children, fake connections and loopback HTTP. No live provider or business MCP is required. The optional AOCI test would start the supplied binary against the supplied repository and call `aoci_rules`; do not enable it on unapproved data.

For strict type checking and Windows integration:

```bash
npm ci --prefix test/.tools --ignore-scripts
modules="$HOME/.pi/agent/install/releases/1.12.0/node_modules"
npm run check -- "$modules"
cli="$modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"
node test/pi-smoke.mjs "$(cygpath -m "$cli")"
```

Set `modules` to your actual Pi installation's `node_modules` if different. `npm run check` without a path uses Pi's managed `current-version` file. The checker resolves host peer declarations from that directory, not from a second Pi runtime. The tested Windows x64 installation uses prebuilt native modules. If there is no matching `node-pty` prebuild, review its native installation requirements before enabling any build scripts.

The smoke test requires Windows ConPTY (build 18309+) and the installed **bundled** Pi 1.12.0 CLI. It refuses a fake TTY or another host version. It creates fresh project, agent, session, home and temp directories under ignored `test/.pi-smoke-*`, whitelists the child environment, uses offline mode, and sets up a synthetic OpenAI-compatible provider bound to `127.0.0.1`. A separate blank-agent trial has no provider configured. The fixture logs method names and process IDs, not arguments. Test workspaces are retained locally for diagnosis and must not be committed.

To update both screenshots after the suite passes:

```bash
PI_CAPTURE=1 node test/pi-smoke.mjs "$(cygpath -m "$cli")"
```

`test/capture.mjs` renders a crop from the actual xterm/headless cells. It requires Cascadia Mono, Consolas or Courier New and refuses crops with common local path markers. Inspect both PNGs before sharing. They are terminal-cell captures, not desktop screenshots or a test of a physical terminal, fonts or IME.

## Follow one call

| Boundary | Responsibility |
| --- | --- |
| `index.ts`, `src/menu.ts` | Register early, gate supported callers, own the session pool, navigate the UI, render recorded results. No MCP API in the UI. |
| `src/config.ts` | Validate and select project definitions. Read the global file only on reference. No writes, expansion or launches. |
| `src/gateway.ts` | Parse one action and build one bounded result for the caller. `connect` and `refresh` are operator-only; `tools` is explicit discovery, not cached browsing. |
| `src/pool.ts`, `src/types.ts` | Own slot generations, cancellation and startup/discovery sharing. Reject a stale catalog or unauthorized target before dispatch. |
| `src/pi-mcp.ts` | Lazy public client import; launch environment, protocol messages, RPC signal lifetimes, HTTP fetch policy and single-send permits. |
| `src/content.ts`, `src/images.ts`, `src/output.ts`, `src/format.ts` | Normalize blocks, check image headers, budget UTF-8, optionally save once, and format live or historical evidence. |

### Lifecycle and limits

- A slot goes from absent to `starting` to `running` to `stopping`. Absent plus a recorded failure displays `failed`. A confirmed close frees the slot. An incomplete close reports failure and blocks re-entry in this pool. There is no process-wide lock across Pi processes or reloads. Unexpected exit never reconnects on its own.
- A configured `timeout` covers each of startup, all discovery pages together, and the dispatched call separately. A cold call may use all three budgets. Shutdown waits up to four seconds. A request timeout can return while shutdown is still in progress. An HTTP cancellation notification or reply without an RPC signal has its own one-second limit. Server-side cancellation and HTTP session DELETE are best effort.
- Limit 16 live slots, 32 users per slot, 2,048 tools and 4 MiB of JSON across pages. The transport counts pages before the client joins them. The pinned client also applies its message and pagination limits. These are not a total process memory limit. Argument JSON is bounded at 256 KiB and must be an object. Tool names and config limits are in the [README](README.md).
- The adapter intentionally uses the client's `listTools()` so stateless header bindings are installed. `AsyncLocalStorage` associates the single dispatch permit with one call, not one server. A second request in that scope is refused. A separate send signal ends a legacy HTTP response stream at the matching RPC result. Never change the fetch body back to a replayable string without retesting 421.
- Up to four images totaling 4 MiB of base64 are accepted. Header checks reject unsupported MIME types, mismatches, dimensions above 8192 per side or 16 million pixels and common animation markers. They are not a full decoder, frame validator or malware scan. Combined normalized text is limited once, including notices and any saved path. A truncated mixed response reports image block positions and retains accepted images for the model.

### Evidence contract

The Pi `toolResult` carries `isError: true` for `error`, `cancelled` or `unknown`. `details.version` is `1`. It includes the action, validated target when available, outcome, an error flag, and applicable fields: `code`, `before`, `after`, `servers`, `tools`, `omittedImages`, `textBytes`, `truncated`, `saved`. Counts and states are observations, not replay instructions. `textBytes` is the normalized text size before truncation. No path, call arguments, raw diagnostic, schema or response body is copied into `details`. Do not infer that the **Pi transcript** excludes these values. Older records can still show a known failure or truncation. Missing evidence stays unknown.

For inspection use Pi's branch and call IDs. Do not read historical paths, reconnect, query a provider or call a server to fill gaps. The gateway does not depend on `pi-tool-inspector` and offers no live reproduction operation.

## Upgrade checklist

1. Review the target Pi `extensions`, `mcp`, `packages`, `cli`, `security` and `tui` docs, the project trust resource list, and the client transport's send/close behavior. Pin the tested client in both manifests and update the adapter version when releasing.
2. Run the suite above. Check real stdio method counts, mock cancellation and race tests, HTTP expiry, response stream cleanup, aggregate limits, 307/308/421, `input_required` and `-32020`. A failed or cancelled action must also assert what **did not** run.
3. Use a blank agent directory and a persisted package entry. Check automatic replacement and explicit `-builtin:mcp`, `--exclude-tools mcp`, untrusted and bare legacy configurations, the read-only menu, child mode, `/new`, `/reload`, branch navigation, history expansion, narrow confirmation, stop and quit. Check the unselected canary never starts and the provider sees only `mcp`.
4. Review `git diff --check`, new files, package contents, markdown links and screenshots. Keep test output, credentials, machine paths, user settings and trust records out of version control. Before release, repeat installation from the intended source and commit at another checkout path. A working local package does not prove a published or cross-machine restore.

## Verification for the 0.2.0 working tree

Windows 10 x64 build 19045, Node 22.24.0, npm 10.9.9, TypeScript 5.9.3, Pi and `pi-mcp` 1.12.0. Of 94 tests, 93 passed and the external AOCI test was skipped. Strict checks covered 20 TypeScript files. A second working-tree copy at a path containing spaces installed both lockfiles offline with scripts disabled, resolved its own client, and passed the same checks and TUI suite. The isolated real TUI exercised an empty agent, repeated persisted loading, a 32-column browser, a 32×12 long-target confirmation and lifecycle cleanup. Seven model calls were matched to seven recorded results by ID and checked against fourteen loopback provider requests. Navigation, discarded drafts, history rendering and tree switching caused no extra model turn or MCP call. No production provider, real AOCI repository, published install, standalone SDK embedding or other OS was verified.
