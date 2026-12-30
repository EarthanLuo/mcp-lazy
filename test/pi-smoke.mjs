// Real Windows ConPTY only; no fake TTY, shell launcher, or live provider.
// Usage: node test/pi-smoke.mjs <absolute path to Pi 1.12.0 dist/bundle/cli.js>
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { release } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { capture, viewport } from "./capture.mjs";

const cli = process.argv[2];
assert.ok(process.argv.length === 3 && isAbsolute(cli ?? "") && basename(cli) === "cli.js" && statSync(cli).isFile(),
  "Usage: node test/pi-smoke.mjs <absolute path to Pi 1.12.0 dist/bundle/cli.js>");
assert.ok(process.platform === "win32" && Number(release().split(".")[2]) >= 18309,
  "This test requires Windows ConPTY (build 18309 or newer); no pipe/WinPTY fallback.");
const distribution = JSON.parse(readFileSync(join(dirname(cli), "..", "..", "package.json"), "utf8"));
assert.equal(distribution.name, "@earendil-works/pi-coding-agent");
assert.equal(distribution.version, "1.12.0", "Use the actual Pi 1.12.0 bundled CLI");

const require = createRequire(new URL("./.tools/package.json", import.meta.url));
for (const name of ["node-pty", "@xterm/headless", ...(process.env.PI_CAPTURE === "1" ? ["@napi-rs/canvas"] : [])]) {
  assert.ok(existsSync(fileURLToPath(new URL(`./.tools/node_modules/${name}/package.json`, import.meta.url))),
    `The smoke test requires ${name} under test/.tools/node_modules (not auto-installed)`);
}
const pty = require("node-pty");
const { Terminal } = require("@xterm/headless");
const root = fileURLToPath(new URL("../", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/echo.mjs", import.meta.url));
const work = mkdtempSync(join(root, "test", ".pi-smoke-"));
const model = "fixture-mcp";
const key = "synthetic-smoke-only";
const target = "echo-fixture";
const hidden = "unselected-canary";
const longTarget = `long-${"x".repeat(100)}-END`;
const uiText = "UI_ROUND_TRIP_43";
const modelText = "MODEL_ROUND_TRIP_79";
const discarded = "DISCARDED_DRAFT_16";
const captureEnabled = process.env.PI_CAPTURE === "1";
const shots = new Map();
const enter = "\r", esc = "\x1b", down = "\x1b[B";
const rootPage = ["MCP servers", target, "View status"];
const stoppedPage = ["Connect", "Discover tools", "View status"];
const connectedPage = ["Discover tools", "Stop server", "View status"];
const cachedPage = ["Browse cached tools", "Refresh tools", "Stop server", "View status"];
const toolsPage = ["MCP tools", "echo", "empty_error"];
const toolPage = ["View schema", "Call tool"];
const handshake = ["initialize", "notifications/initialized"];
const discovery = "tools/list", invocation = "tools/call";

const plan = [
  ["automatic", "list", { action: "list" }, new RegExp(target)],
  ["disabled", "list", { action: "list" }, new RegExp(target)],
  ["disabled", "tools", { action: "tools", server: target }, /echo[\s\S]*empty_error|empty_error[\s\S]*echo/],
  ["disabled", "describe", { action: "describe", server: target, tool: "echo" }, /inputSchema/],
  ["disabled", "echo", { action: "call", server: target, tool: "echo", args: { text: modelText } }, new RegExp(`echo: ${modelText}`)],
  ["disabled", "empty-error", { action: "call", server: target, tool: "empty_error", args: {} }, /error/i, true],
  ["disabled", "stop", { action: "stop", server: target }, /stop/i],
].map(([mode, label, args, result, isError = false], i) => ({
  mode, args, result, isError, id: `call_mcp_smoke_${i + 1}`, prompt: `Smoke ${mode} ${label}`, done: `Model checked ${mode} ${label}.`,
}));
const requests = [];
let pending;
let providerError;
const asText = value => typeof value === "string" ? value : value.map(part => part.text ?? "").join("");

function complete(res, delta, reason) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const [part, finish_reason] of [[{ role: "assistant" }, null], [delta, null], [{}, reason]]) {
    res.write(`data: ${JSON.stringify({ id: "chatcmpl-fixture", object: "chat.completion.chunk", created: 1, model,
      choices: [{ index: 0, delta: part, finish_reason }] })}\n\n`);
  }
  res.end("data: [DONE]\n\n");
}

const server = createServer(async (req, res) => {
  try {
    assert.equal(req.socket.remoteAddress, "127.0.0.1");
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/v1/chat/completions");
    assert.equal(req.headers.authorization, `Bearer ${key}`);
    let raw = "";
    req.setEncoding("utf8");
    for await (const chunk of req) {
      raw += chunk;
      assert.ok(raw.length <= 1_000_000, "Unexpectedly large loopback request");
    }
    const payload = JSON.parse(raw);
    assert.equal(payload.model, model);
    assert.deepEqual(payload.tools?.map(tool => tool.function.name), ["mcp"], "Only the extension gateway may be exposed");
    assert.ok(!raw.includes(discarded), "A discarded UI draft reached the provider");
    const test = plan[Math.floor(requests.length / 2)];
    assert.ok(test && test === pending, "Unexpected or out-of-order provider request");
    const last = payload.messages.at(-1);
    const text = asText(last.content);
    if (requests.length % 2 === 0) {
      assert.equal(last.role, "user");
      assert.equal(text, test.prompt);
      requests.push({ role: "user", id: test.id, text });
      complete(res, { tool_calls: [{ index: 0, id: test.id, type: "function",
        function: { name: "mcp", arguments: JSON.stringify(test.args) } }] }, "tool_calls");
    } else {
      assert.equal(last.role, "tool");
      assert.equal(last.tool_call_id, test.id);
      assert.match(text, test.result);
      if (test.args.action === "list") assert.ok(!text.includes(hidden));
      requests.push({ role: "tool", id: test.id, text });
      complete(res, { content: test.done }, "stop");
    }
  } catch (error) {
    providerError ??= error;
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Unexpected request to smoke provider" } }));
  }
});

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function workspace(mode) {
  const dir = join(work, mode);
  const home = join(dir, "home"), agent = join(home, ".pi", "agent"), project = join(dir, "project");
  const sessions = join(dir, "sessions"), temp = join(dir, "temp");
  for (const folder of [agent, join(project, ".pi"), sessions, temp]) mkdirSync(folder, { recursive: true });
  const methods = join(dir, "echo-methods.jsonl"), canary = join(dir, "canary-methods.jsonl");
  const settingsPath = join(agent, "settings.json");
  if (mode === "trial") {
    writeJson(join(project, ".pi", "mcp.json"), { mcpServers: {
      [target]: { command: process.execPath, args: [fixture, methods], description: "Echo text locally." },
    } });
    return { dir, home, agent, project, sessions, temp, methods, canary, mode };
  }
  const settings = { packages: mode === "bare" ? [] : [root.replace(/[\\/]$/, "")], theme: "dark",
    retry: { enabled: false }, compaction: { enabled: false } };
  // Do not pass --no-mcp or --no-extensions: the automatic case must exercise Pi's replacement rule.
  if (mode === "disabled") settings.extensions = ["-builtin:mcp"];
  writeJson(settingsPath, settings);
  writeJson(join(agent, "models.json"), { providers: { fixture: { api: "openai-completions", apiKey: key,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, models: [{ id: model }] } } });
  const stdio = (log, description) => ({ command: process.execPath, args: [fixture, log], timeout: 5, description });
  writeJson(join(agent, "mcp.json"), { mcpServers: {
    [mode === "short" ? longTarget : target]: stdio(methods, "Echo text locally."),
    [hidden]: stdio(canary, "Global canary not selected by this project."),
  } });
  writeJson(mode === "bare" ? join(project, ".mcp.json") : join(project, ".pi", "mcp.json"), { servers: [mode === "short" ? longTarget : target] });
  return { dir, home, agent, project, sessions, temp, methods, canary, settingsPath, settings, mode };
}

function launch(ws) {
  const systemRoot = process.env.SystemRoot;
  assert.ok(systemRoot && isAbsolute(systemRoot), "A valid Windows SystemRoot is required");
  const env = {
    SystemRoot: systemRoot, WINDIR: systemRoot, ComSpec: join(systemRoot, "System32", "cmd.exe"),
    PATH: [dirname(process.execPath), join(systemRoot, "System32"), systemRoot].join(";"),
    HOME: ws.home, USERPROFILE: ws.home, APPDATA: ws.home, LOCALAPPDATA: ws.home,
    XDG_CONFIG_HOME: ws.home, XDG_CACHE_HOME: ws.home, XDG_DATA_HOME: ws.home,
    TEMP: ws.temp, TMP: ws.temp, TMPDIR: ws.temp,
    PI_CODING_AGENT_DIR: ws.agent, PI_CODING_AGENT_SESSION_DIR: ws.sessions, PI_OFFLINE: "1",
    TERM: "xterm-256color", COLORTERM: "truecolor",
  };
  const term = new Terminal({ allowProposedApi: true, cols: 84, rows: 30, scrollback: 400 });
  const trust = ws.mode === "bare" ? ["-ne", "-e", root] : [ws.mode === "denied" ? "--no-approve" : "--approve"];
  if (ws.mode === "child") env.PI_SUBAGENT_CHILD = "1";
  if (ws.mode !== "readonly") env.MCP_LAZY_MENU_LIVE = "1";
  if (ws.mode === "excluded") trust.push("--exclude-tools", "mcp");
  if (ws.mode === "disabled") trust.push("-e", join(root, "test", "fixtures", "navigate.mjs"));
  const args = ws.mode === "trial" ? [cli, "--offline", "-ne", "-e", root, "--agent-dir", ws.agent, "--approve"] :
    [cli, "--offline", ...trust, "--no-context-files", "--no-skills", "--no-prompt-templates",
    "--no-builtin-tools", "--agent-dir", ws.agent, "--session-dir", ws.sessions, "--model", `fixture/${model}`];
  const proc = pty.spawn(process.execPath, args, { name: env.TERM, cwd: ws.project,
    env, cols: term.cols, rows: term.rows, useConpty: true });
  let exit;
  const output = proc.onData(data => term.write(data));
  const exitEvent = proc.onExit(event => { exit = event; });
  const screen = () => viewport(term).map(row => row?.translateToString(true) ?? "").join("\n");

  async function until(predicate, label, allowExit = false) {
    const deadline = Date.now() + 15_000;
    do {
      if (providerError) throw providerError;
      if (predicate()) return;
      if (exit && !allowExit) break;
      await delay(40);
    } while (Date.now() < deadline);
    throw new Error(`[${ws.mode}] Missing ${label}, exit=${JSON.stringify(exit)}, provider requests=${requests.length}\n${screen()}`);
  }
  async function expect(...markers) {
    await until(() => markers.every(marker => screen().includes(marker)), markers.join(" / "));
  }
  async function keys(...parts) {
    for (const part of parts) {
      await delay(90); // Let Pi consume a standalone Esc before the next sequence.
      assert.equal(exit, undefined, "Pi exited before accepting input");
      proc.write(part);
    }
  }
  const submit = text => keys(text, enter);
  const gone = marker => until(() => !screen().includes(marker), `${marker} dismissed`);

  return { term, screen, until, expect, keys, submit, gone,
    async resize(cols, rows = term.rows) {
      term.resize(cols, rows);
      proc.resize(cols, rows);
      await delay(250);
    },
    async quit() {
      await submit("/quit");
      await until(() => exit !== undefined, "clean /quit", true);
      assert.equal(exit.exitCode, 0);
    },
    async dispose() {
      if (!exit) {
        proc.kill();
        for (let i = 0; i < 50 && !exit; i++) await delay(40);
      }
      output.dispose();
      exitEvent.dispose();
      term.dispose();
    },
  };
}

function jsonl(path) {
  return readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}

function checkMethods(ws, ...expectedProcesses) {
  assert.ok(!existsSync(ws.canary), "Unselected global server (built-in eager startup canary) was launched");
  if (expectedProcesses.length === 0) {
    assert.ok(!existsSync(ws.methods), "Server must not even launch before an explicit operation");
    return [];
  }
  assert.ok(existsSync(ws.methods), "No stdio fixture trace");
  const rows = jsonl(ws.methods);
  const pids = [...new Set(rows.map(row => row.pid))];
  assert.equal(pids.length, expectedProcesses.length, "Expected one process per start, and no implicit restart");
  assert.deepEqual(rows, expectedProcesses.flatMap((methods, i) => methods.map(method => ({ method, pid: pids[i] }))));
  return pids;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === "ESRCH") return false; throw error; }
}

function checkPackage(ws) {
  const current = JSON.parse(readFileSync(ws.settingsPath, "utf8"));
  assert.deepEqual(current.packages, ws.settings.packages);
  assert.deepEqual(current.extensions ?? [], ws.settings.extensions ?? []);
}

async function snapshot(ui, name, first, last) {
  if (!captureEnabled) return;
  await delay(150);
  shots.set(name, capture(ui.term, first, last));
}

async function modelTurn(ui, mode, action) {
  const start = requests.length;
  const test = plan[start / 2];
  assert.equal(test.mode, mode);
  assert.equal(test.args.action, action);
  pending = test;
  await ui.submit(test.prompt);
  await ui.expect(test.done);
  await delay(200);
  assert.equal(requests.length, start + 2, `Expected one prompt and one tool follow-up for ${test.id}`);
  pending = undefined;
}

async function browseCold(ui, ws, oldArguments = false) {
  const count = requests.length;
  await ui.submit(oldArguments ? `/mcp call ${target} echo {"text":"OLD_ARGUMENTS"}` : "/mcp");
  await ui.expect(...rootPage, ...(oldArguments ? ["Arguments ignored"] : []));
  assert.ok(!ui.screen().includes(hidden));
  await ui.keys(enter);
  await ui.expect(...stoppedPage);
  await ui.keys(esc);
  await ui.expect(...rootPage);
  await ui.keys(esc);
  await ui.gone("MCP servers");
  await delay(250);
  assert.equal(requests.length, count, "Browsing and Esc must not contact the provider");
  checkMethods(ws);
}

async function restricted(ui, ws) {
  await ui.expect(model);
  await ui.submit("/mcp call echo-fixture echo {}");
  if (ws.mode === "child") {
    await ui.expect("requires the main interactive session");
  } else if (ws.mode === "excluded" || ws.mode === "readonly") {
    await ui.expect(...rootPage);
    await ui.keys(enter, enter);
    await ui.expect(ws.mode === "readonly" ? "Read-only menu" : "MCP is unavailable");
    await ui.keys(esc, esc, esc);
  } else {
    await ui.expect("No servers selected", "View status");
    assert.ok(!ui.screen().includes(target));
    await ui.keys(enter);
    await ui.expect(ws.mode === "bare" ? "includeDotMcp" : "not trusted");
    await ui.keys(esc, esc);
  }
  await delay(250);
  assert.equal(requests.length, 0);
  checkMethods(ws);
}

async function shortTerminal(ui, ws) {
  await ui.expect(model);
  await ui.submit("/mcp");
  await ui.expect("MCP servers", "long-");
  await ui.keys(enter, enter);
  await ui.expect(...connectedPage);
  const [pid] = checkMethods(ws, handshake);
  await ui.resize(32, 12);
  await ui.keys(down, enter); // Stop server, but not yet confirmed.
  await ui.expect("Confirm stop", "Enter next");
  assert.ok(!ui.screen().includes("Stop server"));
  let review = "";
  for (let i = 0; i < 6 && ui.screen().includes("Enter next"); i++) {
    review += ui.screen().replace(/\s+/g, "");
    await ui.keys(down, enter);
    await delay(180);
    assert.ok(alive(pid), "Review navigation must never confirm an action");
  }
  await ui.expect("Cancel", "Stop server");
  review += ui.screen().replace(/\s+/g, "");
  assert.ok(review.includes("-END") && review.includes("Disconnect") && review.includes("calls."), review);
  await ui.keys(enter); // Defaults to cancel after review.
  await ui.resize(84, 30);
  await ui.expect(...connectedPage);
  assert.ok(alive(pid));
  await ui.keys(esc, esc);
  checkMethods(ws, handshake);
  return pid;
}

async function automatic(ui, ws) {
  await ui.expect(model);
  await browseCold(ui, ws, true);
  await modelTurn(ui, ws.mode, "list");
  checkMethods(ws);
  await ui.submit("/new");
  await ui.expect("New session started");
  await browseCold(ui, ws); // A second session_start stays cold too.
  await ui.submit("/reload");
  await ui.expect("Reloaded");
  await browseCold(ui, ws);
}

async function explicitlyDisabled(ui, ws) {
  const before = requests.length;
  await ui.expect(model);
  await browseCold(ui, ws);
  await ui.submit("/mcp");
  await ui.expect(...rootPage);
  await snapshot(ui, "mcp-servers.png", "MCP servers", "View status");
  await ui.keys(enter);
  await ui.expect(...stoppedPage);
  await ui.keys(enter); // Connect only.
  await ui.expect(...connectedPage);
  const [firstPid] = checkMethods(ws, handshake);
  assert.ok(alive(firstPid), "Connect did not keep a server running");
  await ui.keys(enter); // Discover tools.
  await ui.expect(...toolsPage);
  const discovered = [...handshake, discovery];
  checkMethods(ws, discovered);
  await snapshot(ui, "mcp-tools.png", "MCP tools", "empty_error");
  await ui.resize(32);
  await ui.expect(...toolsPage);
  await ui.keys(enter);
  await ui.expect(...toolPage);
  await ui.keys(enter);
  await ui.expect("inputSchema", '"text"', '"string"');
  checkMethods(ws, discovered);
  await ui.keys(esc);
  await ui.expect(...toolPage);

  const draftCall = async text => {
    await ui.keys(down, enter);
    await ui.expect("JSON arguments");
    await ui.submit(JSON.stringify({ text }));
    await ui.expect("Confirm call", "Cancel");
    checkMethods(ws, discovered);
  };
  await draftCall(discarded);
  await ui.keys(esc);
  await ui.expect(...toolPage);
  checkMethods(ws, discovered);
  await draftCall(discarded);
  await ui.keys(enter); // Default Cancel must not send the draft.
  await ui.expect(...toolPage);
  checkMethods(ws, discovered);
  await draftCall(uiText);
  await ui.keys(down, enter);
  await ui.expect("Call result", `echo: ${uiText}`);
  const firstRun = [...discovered, invocation];
  checkMethods(ws, firstRun);
  await ui.keys(esc);
  await ui.expect(...toolPage);
  await ui.keys(esc);
  await ui.expect(...toolsPage);
  await ui.keys(esc);
  await ui.expect(...cachedPage);
  await ui.keys(enter); // Cached browsing may not rediscover or call a tool.
  await ui.expect(...toolsPage);
  checkMethods(ws, firstRun);
  await ui.keys(down, enter, down, enter); // empty_error -> Call tool
  await ui.expect("JSON arguments");
  await ui.submit("{}");
  await ui.expect("Confirm call");
  await ui.keys(down, enter);
  await ui.expect("Call result · error");
  const empty = `MCP tool "${target}/empty_error" reported an error with no message.`;
  assert.ok(ui.screen().replace(/\s+/g, " ").includes(empty));
  firstRun.push(invocation);
  checkMethods(ws, firstRun);
  await ui.keys(esc, esc, esc);
  await ui.expect(...cachedPage);
  await ui.keys(down, enter); // Explicit refresh, not a reconnect.
  await ui.expect(...toolsPage);
  firstRun.push(discovery);
  checkMethods(ws, firstRun);
  await ui.keys(esc);
  await ui.expect(...cachedPage);
  await ui.keys(down, down, enter);
  await ui.expect("Confirm stop", "Cancel");
  assert.ok(alive(firstPid), "Stop took effect before confirmation");
  await ui.keys(down, enter);
  await ui.expect(...stoppedPage);
  await ui.until(() => !alive(firstPid), "confirmed stop to terminate fixture");
  checkMethods(ws, firstRun);

  await ui.resize(84);
  await ui.keys(down, enter); // Discover directly from stopped: initialize and list once.
  await ui.expect(...toolsPage);
  const [, reloadPid] = checkMethods(ws, firstRun, discovered);
  assert.ok(alive(reloadPid));
  await ui.keys(esc);
  await ui.expect(...cachedPage);
  await ui.keys(esc);
  await ui.expect(...rootPage);
  await ui.keys(esc);
  await ui.gone("MCP servers");
  await ui.submit("/reload");
  await ui.expect("Reloaded");
  await ui.until(() => !alive(reloadPid), "reload to close the live fixture without reconnecting");
  await ui.submit("/mcp");
  await ui.expect(...rootPage);
  await ui.keys(enter);
  await ui.expect(...stoppedPage);
  await ui.keys(esc);
  await ui.expect(...rootPage);
  await ui.keys(esc);
  await ui.gone("MCP servers");
  checkPackage(ws);
  checkMethods(ws, firstRun, discovered);
  assert.equal(requests.length, before, "Interactive browsing, calls, stop and reload must not prompt the model");

  await modelTurn(ui, ws.mode, "list");
  checkMethods(ws, firstRun, discovered);
  await modelTurn(ui, ws.mode, "tools");
  const [, , modelPid] = checkMethods(ws, firstRun, discovered, discovered);
  await modelTurn(ui, ws.mode, "describe");
  checkMethods(ws, firstRun, discovered, discovered);
  await modelTurn(ui, ws.mode, "call");
  checkMethods(ws, firstRun, discovered, [...discovered, invocation]);
  await modelTurn(ui, ws.mode, "call");
  assert.equal(requests.at(-1).text, empty, "Both entry points must agree on empty errors");
  const modelRun = [...discovered, invocation, invocation];
  checkMethods(ws, firstRun, discovered, modelRun);
  await modelTurn(ui, ws.mode, "stop");
  await ui.until(() => !alive(modelPid), "model stop to terminate fixture");
  checkMethods(ws, firstRun, discovered, modelRun);
  assert.equal(requests.length, before + 12);
  await ui.keys("\x0f", "\x0f"); // Inspect saved tool rows (expand, collapse) without another MCP request.
  await ui.submit("/reload");
  await delay(900);
  await browseAfterHistory(ui);
  checkMethods(ws, firstRun, discovered, modelRun);
  await ui.submit("/mcp");
  await ui.expect(...rootPage);
  await ui.keys(enter, enter);
  await ui.expect(...connectedPage);
  const runs = [firstRun, discovered, modelRun, handshake];
  const branchPid = checkMethods(ws, ...runs).at(-1);
  await ui.keys(esc, esc);
  await ui.submit("/fixture-branch");
  await ui.expect("Fixture branch active");
  await ui.until(() => !alive(branchPid), "tree navigation closed the old branch connection");
  await browseAfterHistory(ui);
  checkMethods(ws, ...runs);
  assert.equal(requests.length, before + 12);
  return runs;
}

async function browseAfterHistory(ui) {
  await ui.submit("/mcp");
  await ui.expect(...rootPage, "stopped");
  await ui.keys(esc);
}

function checkSessions(ws) {
  const paths = readdirSync(ws.sessions, { recursive: true }).filter(name => name.endsWith(".jsonl"));
  assert.ok(paths.length, "Pi did not persist a session in the isolated session directory");
  const log = paths.flatMap(name => jsonl(join(ws.sessions, name)));
  assert.ok(!JSON.stringify(log).includes(discarded), "A discarded draft was persisted");
  const calls = log.flatMap(entry => entry.message?.role === "assistant"
    ? entry.message.content.filter(block => block.type === "toolCall") : []);
  const results = log.flatMap(entry => entry.message?.role === "toolResult" ? [entry.message] : []);
  const expected = plan.filter(test => test.mode === ws.mode);
  assert.deepEqual(calls.map(call => call.id), expected.map(test => test.id));
  assert.deepEqual(results.map(result => result.toolCallId), expected.map(test => test.id));
  const byId = new Map(results.map(result => [result.toolCallId, result]));
  for (const [i, test] of expected.entries()) {
    assert.equal(calls[i].name, "mcp");
    assert.deepEqual(calls[i].arguments, test.args);
    const result = byId.get(test.id);
    assert.equal(result.toolName, "mcp");
    assert.equal(result.isError, test.isError);
    assert.equal(result.details?.action, test.args.action);
    assert.equal(result.details.outcome, test.isError ? "error" : "ok");
    const details = JSON.stringify(result.details);
    assert.doesNotMatch(details, /"(?:args|arguments|params|inputSchema|content|structuredContent|raw)"\s*:/i);
    for (const marker of [modelText, uiText, discarded]) assert.ok(!details.includes(marker), `Payload leaked into details for ${test.id}`);
    const persistedText = asText(result.content);
    assert.match(persistedText, test.result);
    assert.equal(persistedText, requests.find(request => request.role === "tool" && request.id === test.id)?.text);
  }
}

async function run(ws, scenario) {
  const ui = launch(ws);
  try {
    const result = await scenario(ui, ws);
    await ui.quit();
    return result;
  } catch (error) {
    writeFileSync(join(ws.dir, "failure-screen.txt"), ui.screen());
    throw error;
  } finally {
    await ui.dispose();
  }
}

try {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  console.log(`Pi ${distribution.version}, Windows ConPTY + xterm/headless: ${work}`);
  for (const mode of ["denied", "bare", "excluded", "child", "readonly"]) {
    const restrictedWorkspace = workspace(mode);
    await run(restrictedWorkspace, restricted);
    checkMethods(restrictedWorkspace);
  }
  console.log("Verified untrusted, bare .mcp.json, excluded gateway, child and read-only boundaries.");
  const trial = workspace("trial");
  await run(trial, async ui => {
    await ui.expect("[Extensions]");
    await ui.submit("/mcp");
    await ui.expect(...rootPage);
    checkMethods(trial);
    await ui.keys(enter, down, enter);
    await ui.expect(...toolsPage);
    checkMethods(trial, [...handshake, discovery]);
    await ui.keys(esc, esc, esc);
    assert.equal(requests.length, 0);
  });
  console.log("Verified one-session trial with a blank agent directory and no model configuration.");
  const short = workspace("short");
  const shortPid = await run(short, shortTerminal);
  assert.ok(!alive(shortPid), "Quit did not close a live connection");
  console.log("Verified 32x12 long target and warning review, default cancellation and quit teardown.");
  const auto = workspace("automatic");
  await run(auto, automatic);
  checkMethods(auto);
  checkPackage(auto);
  checkSessions(auto);
  // Start a fresh Pi process using the same persisted packages entry, not -e or an installer.
  await run(auto, async ui => {
    await ui.expect(model);
    await browseCold(ui, auto);
  });
  checkPackage(auto);
  checkMethods(auto);

  const disabled = workspace("disabled");
  const expectedProcesses = await run(disabled, explicitlyDisabled);
  checkMethods(disabled, ...expectedProcesses);
  checkPackage(disabled);
  checkSessions(disabled);
  if (providerError) throw providerError;
  assert.equal(requests.length, plan.length * 2);
  if (captureEnabled) {
    assert.equal(shots.size, 2);
    const assets = join(root, "assets");
    mkdirSync(assets, { recursive: true });
    for (const [name, png] of shots) writeFileSync(join(assets, name), png);
    console.log(`Captured ${[...shots.keys()].join(", ")} from xterm cells.`);
  }
  console.log(`Verified automatic/explicit replacement, persistent package reload, narrow UI, ${plan.length} paired calls and ${requests.length} loopback requests.`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  // Some node-pty releases retain a native ConPTY handle after child exit.
  process.exit(process.exitCode ?? 0);
}
