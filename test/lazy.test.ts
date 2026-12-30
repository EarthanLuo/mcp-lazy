import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { McpServerPool } from "../src/pool.ts";
import { launchEnvironment } from "../src/pi-mcp.ts";

test("stdio exports only allowlisted variables and explicit templates", (t) => {
	const marker = "MCP_LAZY_SYNTHETIC_LOCAL_ENV";
	process.env[marker] = "synthetic";
	t.after(() => { delete process.env[marker]; });
	const env = launchEnvironment({ EXPLICIT: "${MCP_LAZY_SYNTHETIC_LOCAL_ENV}" });
	assert.equal(env.EXPLICIT, "synthetic");
	assert.equal(env[marker], undefined);
	assert.throws(() => launchEnvironment({ EXPLICIT: "!synthetic" }), /disabled/);
});

const FAKE_SERVER_SOURCE = `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const markerPath = process.argv[2];
const pidPath = process.argv[3];
writeFileSync(markerPath, "started");
writeFileSync(pidPath, String(process.pid));

const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");

createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const message = JSON.parse(trimmed);
  if (message.id === undefined) return;
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0.1.0" } } });
    return;
  }
  if (message.method === "tools/list") {
    send({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "echo", description: "Echo text\\nsecond line", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] } });
    return;
  }
  if (message.method === "tools/call") {
    const args = message.params?.arguments ?? {};
    send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "echo: " + String(args.text ?? "") }] } });
    return;
  }
  if (message.method === "ping") {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
    return;
  }
  send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found: " + message.method } });
}).on("close", () => process.exit(0));
`;

function tempDir(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "mcp-lazy-fake-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (condition()) return;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

test("a fake stdio MCP server starts on first use, answers a call, and is cleaned up by closeAll", async (t) => {
	const dir = tempDir(t);
	const serverScript = join(dir, "fake-server.mjs");
	writeFileSync(serverScript, FAKE_SERVER_SOURCE);
	const markerPath = join(dir, "started.marker");
	const pidPath = join(dir, "server.pid");

	const pool = new McpServerPool(dir);
	pool.setServers([
		{
			name: "fake",
			config: { command: process.execPath, args: [serverScript, markerPath, pidPath] },
			source: join(dir, "mcp.json"),
			scope: "project",
		},
	]);

	const before = pool.list();
	assert.equal(before.length, 1);
	assert.equal(before[0]!.state, "stopped");
	assert.equal(existsSync(markerPath), false, "configuring and listing must not start the server");

	const tools = await pool.listTools("fake");
	assert.equal(existsSync(markerPath), true, "the first use starts the server");
	assert.deepEqual(tools.map((tool) => tool.name), ["echo"]);

	const running = pool.list()[0]!;
	assert.equal(running.state, "running");
	assert.equal(running.toolCount, 1);

	const result = await pool.callTool("fake", "echo", { text: "hello" });
	const first = result.content?.[0];
	assert.equal(first?.type, "text");
	assert.equal(first?.text, "echo: hello");

	const pid = Number(readFileSync(pidPath, "utf8"));
	assert.ok(Number.isInteger(pid) && pid > 0);
	assert.equal(isProcessAlive(pid), true);

	await pool.closeAll();
	const afterClose = pool.list()[0]!;
	assert.equal(afterClose.state, "stopped");
	assert.equal(afterClose.toolCount, undefined);
	await waitFor(() => !isProcessAlive(pid), 5000);
	assert.equal(isProcessAlive(pid), false, "closeAll terminates the server process");
});

test("a failed start records failed state without exposing stderr and the next request reconnects", async (t) => {
	const dir = tempDir(t);
	const pool = new McpServerPool(dir);
	pool.setServers([
		{
			name: "broken",
			config: {
				command: process.execPath,
				args: ["-e", "process.stderr.write('boom from fake server'); process.exit(1);"],
				timeout: 10,
			},
			source: join(dir, "mcp.json"),
			scope: "project",
		},
	]);

	await assert.rejects(pool.listTools("broken"), (error: Error) => {
		assert.match(error.message, /^MCP server "broken" failed to connect: /);
		assert.doesNotMatch(error.message, /boom from fake server/);
		return true;
	});
	const failed = pool.list()[0]!;
	assert.equal(failed.state, "failed");
	assert.ok(failed.error);
	assert.doesNotMatch(failed.error, /boom from fake server/);

	// A failed server is retried on the next use instead of staying stuck.
	await assert.rejects(pool.listTools("broken"), /MCP server "broken" failed to connect: /);
	assert.equal(pool.list()[0]!.state, "failed");

	await assert.rejects(pool.connect("unknown"), /MCP server "unknown" is not configured for this project\./);

	await pool.closeAll();
});
