import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { inspect } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { McpServerPool } from "../src/pool.ts";

const VERSION = "2026-07-28";
const SESSION = "synthetic-session-marker";
const DIAGNOSTIC = "synthetic-private-diagnostic-marker";
const ECHO = "synthetic-echo-marker";
const TOOL = { name: "echo", inputSchema: { type: "object", properties: {} } };
type Message = { id?: number | string; method: string; params?: Record<string, unknown> };
type Mode = "normal" | "hang" | "expired" | "mismatch" | "input" | "redirect307" | "redirect308" | "misdirected" | "stream" | "reject" | "stall" | "oversize";

async function until(done: () => boolean) {
	for (let n = 0; n < 250; n++) {
		if (done()) return;
		await delay(10);
	}
	assert.fail("Condition not met before deadline");
}

async function fixture(t: TestContext, protocol?: string) {
	const methods: string[] = [];
	const paths: string[] = [];
	const sessions: (string | undefined)[] = [];
	let mode: Mode = "normal";
	let roots = false, pending = 0;
	const held = Promise.withResolvers<void>();
	const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
		paths.push(`${req.method} ${req.url}`);
		if (req.method === "GET") { res.writeHead(405).end(); return; }
		if (req.method === "DELETE") { res.writeHead(204).end(); return; }
		try {
			let body = "";
			for await (const chunk of req) body += chunk;
			const message = JSON.parse(body) as Message;
			methods.push(message.method);
			sessions.push(req.headers["mcp-session-id"] as string | undefined);
			if (req.url === "/redirect-target") { res.writeHead(500).end(); return; }
			if (message.method === "initialize") roots = Object.hasOwn(message.params?.capabilities ?? {}, "roots");
			if (mode === "stall" && ["tools/call", "notifications/cancelled"].includes(message.method)) {
				pending++;
				res.once("close", () => pending--);
				return;
			}
			if (message.method === "tools/call") {
				if (mode === "stream") {
					pending++;
					res.once("close", () => pending--);
					res.writeHead(200, { "content-type": "text/event-stream" });
					res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: ECHO }] } })}\n\n`);
					return;
				}
				if (mode === "reject") {
					if (methods.filter((m) => m === "tools/call").length === 1) await held.promise;
					else {
						res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: DIAGNOSTIC } }));
						return;
					}
				}
				if (mode === "expired") { res.writeHead(404).end(DIAGNOSTIC); return; }
				if (mode === "redirect307" || mode === "redirect308") {
					res.writeHead(mode === "redirect307" ? 307 : 308, { location: "/redirect-target" }).end(); return;
				}
				if (mode === "misdirected") { res.writeHead(421).end(); return; }
			}
			if (message.method === "notifications/initialized" && mode === "hang") return;
			if (message.id === undefined) { res.writeHead(202).end(); return; }
			let result: unknown;
			if (message.method === "initialize") {
				res.setHeader("mcp-session-id", SESSION);
				result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "synthetic", version: "1" } };
			} else if (message.method === "server/discover") {
				result = { supportedVersions: [VERSION], capabilities: { tools: {} } };
			} else if (message.method === "tools/list") {
				result = mode === "oversize" ? { tools: [{ ...TOOL, description: "x".repeat(2200000) }], nextCursor: String(methods.length) } : { tools: [TOOL] };
			} else if (message.method === "tools/call" && mode === "mismatch") {
				res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32020, message: "synthetic mismatch" } })); return;
			} else if (message.method === "tools/call" && mode === "input") {
				result = { resultType: "input_required", inputRequests: { roots: { method: "roots/list" } }, requestState: "synthetic-state" };
			} else if (message.method === "tools/call") {
				result = { content: [{ type: "text", text: ECHO }] };
			} else {
				result = {};
			}
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
		} catch {
			if (!res.headersSent) res.writeHead(400);
			res.end();
		}
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const pool = new McpServerPool(process.cwd());
	pool.setServers([{ name: "local", config: { url: `http://127.0.0.1:${address.port}/mcp`, timeout: 2, ...(protocol ? { protocol } : {}) }, scope: "project", source: "test" }]);
	t.after(async () => {
		try { await pool.closeAll(); } finally {
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
		}
	});
	return { pool, methods, paths, sessions, held, roots: () => roots, pending: () => pending, setMode(value: Mode) { mode = value; }, count(method: string) { return methods.filter((m) => m === method).length; } };
}

test("a stalled initialized notification cannot bypass the overall connection deadline", { timeout: 8000 }, async (t) => {
	const f = await fixture(t);
	f.setMode("hang");
	await assert.rejects(f.pool.connect("local"), /timed out/);
	await until(() => f.pool.list()[0]!.state === "failed");
	assert.equal(f.count("tools/list"), 0);
	assert.equal(f.paths.filter((p) => p.startsWith("DELETE")).length, 1);
});

test("legacy HTTP handshake, explicit discovery, reuse and close", { timeout: 10000 }, async (t) => {
	const f = await fixture(t);
	await f.pool.connect("local");
	assert.equal(f.count("initialize"), 1);
	assert.equal(f.count("notifications/initialized"), 1);
	assert.equal(f.roots(), false, "remote HTTP cannot request the local working directory");
	assert.equal(f.count("tools/list"), 0, "connect must not discover tools");
	assert.deepEqual((await f.pool.listTools("local")).map((tool) => tool.name), ["echo"]);
	assert.equal(f.count("tools/list"), 1);
	for (let i = 0; i < 2; i++) {
		const result = await f.pool.callTool("local", "echo", {});
		assert.equal(result.content?.[0]?.text, ECHO);
	}
	assert.equal(f.count("initialize"), 1);
	assert.equal(f.count("tools/list"), 1);
	assert.equal(f.count("tools/call"), 2);
	assert.ok(f.sessions[f.methods.indexOf("tools/call")] === SESSION);
	await f.pool.stop("local");
	assert.equal(f.paths.filter((p) => p === "DELETE /mcp").length, 1);
	await f.pool.closeAll();
	await assert.rejects(f.pool.callTool("local", "echo", {}));
});

test("expired session rejects without retry or diagnostic leakage; next explicit request reconnects", { timeout: 10000 }, async (t) => {
	const f = await fixture(t);
	await f.pool.connect("local");
	await f.pool.listTools("local");
	f.setMode("expired");
	let failure: unknown;
	try { await f.pool.callTool("local", "echo", {}); } catch (error) { failure = error; }
	assert.ok(failure, "session expiration must reject");
	assert.ok(!inspect(failure, { depth: 8 }).includes(DIAGNOSTIC));
	assert.ok(!JSON.stringify(f.pool.list()).includes(DIAGNOSTIC));
	assert.equal(f.count("tools/call"), 1);
	assert.equal(f.count("initialize"), 1, "no implicit reconnection");
	f.setMode("normal");
	const result = await f.pool.callTool("local", "echo", {});
	assert.equal(result.content?.[0]?.text, ECHO);
	assert.equal(f.count("initialize"), 2);
	assert.equal(f.count("tools/call"), 2);
});

test("a rejected RPC leaves another call on the same session alive", { timeout: 8000 }, async (t) => {
	const f = await fixture(t);
	f.setMode("reject");
	const first = f.pool.callTool("local", "echo");
	await until(() => f.count("tools/call") === 1);
	await assert.rejects(f.pool.callTool("local", "echo"), /request rejected/);
	f.held.resolve();
	assert.equal((await first).content?.[0]?.text, ECHO);
	assert.equal(f.count("initialize"), 1);
	assert.equal(f.count("tools/call"), 2);
});

test("legacy SSE response streams end at the final result, not at stop", { timeout: 8000 }, async (t) => {
	const f = await fixture(t);
	f.setMode("stream");
	for (let n = 0; n < 3; n++) assert.equal((await f.pool.callTool("local", "echo")).content?.[0]?.text, ECHO);
	await until(() => !f.pending());
	assert.equal(f.pool.list()[0]?.state, "running");
	assert.equal(f.count("tools/call"), 3);
});

test("simultaneous cancellations also bound stalled cancellation POSTs", { timeout: 8000 }, async (t) => {
	const f = await fixture(t);
	f.setMode("stall");
	const abort = new AbortController();
	const calls = [1, 2].map(() => f.pool.callTool("local", "echo", {}, abort.signal));
	await until(() => f.pending() === 2);
	abort.abort();
	await Promise.all(calls.map((call) => assert.rejects(call, /outcome unknown/)));
	await until(() => f.count("notifications/cancelled") === 2 && !f.pending());
	assert.equal(f.count("tools/call"), 2);
});

test("aggregate discovery limit stops pagination without caching partial tools", async (t) => {
	const f = await fixture(t);
	f.setMode("oversize");
	await assert.rejects(f.pool.listTools("local"));
	assert.equal(f.count("tools/list"), 2);
	assert.equal(f.pool.cachedTools("local"), undefined);
});

for (const mode of ["mismatch", "input"] as const) {
	test(`stateless ${mode} must not replay a tool call`, { timeout: 10000 }, async (t) => {
		const f = await fixture(t, VERSION);
		await f.pool.connect("local");
		assert.equal(f.count("initialize"), 0);
		assert.equal(f.count("server/discover"), 1);
		assert.equal(f.count("tools/list"), 0);
		f.setMode(mode);
		await assert.rejects(f.pool.callTool("local", "echo", {}));
		assert.equal(f.count("tools/list"), 1, "callTool discovers before dispatch");
		assert.equal(f.count("tools/call"), 1, "side-effecting request must not be repeated");
	});
}

for (const mode of ["redirect307", "redirect308", "misdirected"] as const) {
	test(`HTTP ${mode} must not redirect or replay a tool call`, { timeout: 10000 }, async (t) => {
		const f = await fixture(t);
		await f.pool.connect("local");
		await f.pool.listTools("local");
		f.setMode(mode);
		await assert.rejects(f.pool.callTool("local", "echo", {}));
		assert.equal(f.count("tools/call"), 1);
		assert.equal(f.paths.filter((p) => p.endsWith("/redirect-target")).length, 0);
		assert.equal(f.count("initialize"), 1);
	});
}
