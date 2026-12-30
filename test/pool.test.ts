import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { McpServerPool } from "../src/pool.ts";
import { GatewayError, type Connection, type McpCallToolResult, type McpTool } from "../src/types.ts";

const deferred = <T>() => Promise.withResolvers<T>();
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const tools: McpTool[] = [{ name: "echo" }];
const result: McpCallToolResult = { content: [{ type: "text", text: "ok" }] };

class FakeConnection implements Connection {
	connectGate = deferred<void>();
	listGate = deferred<McpTool[]>();
	callGate = deferred<McpCallToolResult>();
	closeGate = deferred<void>();
	connects = 0;
	lists = 0;
	calls: { name: string; args: Record<string, unknown>; signal: AbortSignal }[] = [];
	closes = 0;
	closeListeners = new Set<() => void>();
	changeListeners = new Set<() => void>();
	connect() { this.connects++; return this.connectGate.promise; }
	listTools(_signal: AbortSignal) { this.lists++; return this.listGate.promise; }
	callTool(name: string, args: Record<string, unknown>, signal: AbortSignal) {
		this.calls.push({ name, args, signal });
		return this.callGate.promise;
	}
	onClose(cb: () => void) { this.closeListeners.add(cb); return () => { this.closeListeners.delete(cb); }; }
	onToolsChanged(cb: () => void) { this.changeListeners.add(cb); return () => { this.changeListeners.delete(cb); }; }
	close() { this.closes++; return this.closeGate.promise; }
	closed() { for (const cb of this.closeListeners) cb(); }
	changed() { for (const cb of this.changeListeners) cb(); }
}

function setup(t: TestContext, timeout = 1, allowed = () => true) {
	const connections: FakeConnection[] = [];
	const pool = new McpServerPool("/synthetic", async () => {
		const connection = new FakeConnection();
		connections.push(connection);
		return connection;
	}, allowed);
	pool.setServers([{ name: "server", scope: "project", source: "synthetic", config: { command: "unused", timeout } }]);
	t.after(async () => {
		for (const c of connections) c.closeGate.resolve();
		await pool.closeAll();
	});
	return { pool, connections };
}

function rejectsCode(p: Promise<unknown>, code: GatewayError["code"], dispatched = false) {
	return assert.rejects(p, (error: unknown) => {
		assert.ok(error instanceof GatewayError);
		assert.equal(error.code, code);
		assert.equal(error.dispatched, dispatched);
		if (dispatched) assert.match(error.message, /outcome unknown/i);
		return true;
	});
}

async function ready(pool: McpServerPool, connections: FakeConnection[]) {
	const opening = pool.connect("server");
	await tick();
	const c = connections.at(-1)!;
	c.connectGate.resolve();
	await opening;
	return c;
}

async function catalog(pool: McpServerPool, c: FakeConnection) {
	const listing = pool.listTools("server");
	c.listGate.resolve(tools);
	return listing;
}

test("concurrent first use shares startup; cancelling one waiter leaves the other alive", async (t) => {
	const { pool, connections } = setup(t);
	const abort = new AbortController();
	const first = pool.connect("server", abort.signal);
	const second = pool.connect("server");
	await tick();
	assert.equal(connections.length, 1);
	const c = connections[0]!;
	assert.equal(c.connects, 1);
	abort.abort();
	await rejectsCode(first, "cancelled");
	assert.equal(c.closes, 0);
	c.connectGate.resolve();
	await second;
	assert.equal(pool.list()[0]!.state, "running");
});

test("last cancelled startup waiter retires its connection and ignores late completion", async (t) => {
	const { pool, connections } = setup(t);
	const abort = new AbortController();
	const opening = pool.connect("server", abort.signal);
	await tick();
	const c = connections[0]!;
	c.closeGate.resolve();
	abort.abort();
	await rejectsCode(opening, "cancelled");
	c.connectGate.resolve();
	await tick();
	assert.equal(c.closes, 1);
	assert.equal(pool.list()[0]!.state, "stopped");
});

test("connect does not discover; discovery is shared, cached and invalidated by notification", async (t) => {
	const { pool, connections } = setup(t);
	const c = await ready(pool, connections);
	assert.equal(c.lists, 0);
	const a = pool.listTools("server");
	const b = pool.listTools("server");
	assert.equal(c.lists, 1);
	c.listGate.resolve(tools);
	assert.strictEqual(await a, await b);
	assert.strictEqual(await pool.listTools("server"), pool.cachedTools("server"));
	c.changed();
	assert.equal(pool.cachedTools("server"), undefined);
	c.listGate = deferred<McpTool[]>();
	const refreshed = pool.listTools("server");
	assert.equal(c.lists, 2);
	const newTools = [{ name: "new" }];
	c.listGate.resolve(newTools);
	assert.strictEqual(await refreshed, newTools);
});

test("change during discovery rejects the stale result", async (t) => {
	const { pool, connections } = setup(t);
	const c = await ready(pool, connections);
	c.closeGate.resolve();
	const listing = pool.listTools("server");
	c.changed();
	c.listGate.resolve(tools);
	await rejectsCode(listing, "unavailable");
	assert.equal(pool.cachedTools("server"), undefined);
});

test("a cancelled or invalidated refresh does not interrupt an unrelated call or cache a late page", async (t) => {
	for (const mode of ["changed", "cancelled"]) {
		const { pool, connections } = setup(t);
		const c = await ready(pool, connections);
		await catalog(pool, c);
		const call = pool.callTool("server", "echo");
		await tick();
		c.listGate = deferred<McpTool[]>();
		const controller = new AbortController();
		const refresh = pool.listTools("server", controller.signal, true);
		if (mode === "changed") {
			c.changed();
			c.listGate.resolve(tools);
			await rejectsCode(refresh, "unavailable");
		} else {
			controller.abort();
			await rejectsCode(refresh, "cancelled");
			c.listGate.resolve(tools);
		}
		await tick();
		assert.equal(pool.cachedTools("server"), undefined);
		assert.equal(c.closes, 0);
		c.callGate.resolve(result);
		assert.equal(await call, result);
	}
});

test("a sole cancellation cannot discard a discovery still needed by a second waiter", async (t) => {
	const { pool, connections } = setup(t);
	const c = await ready(pool, connections);
	const controller = new AbortController();
	const first = pool.listTools("server", controller.signal);
	const second = pool.listTools("server");
	controller.abort();
	await rejectsCode(first, "cancelled");
	c.listGate.resolve(tools);
	assert.equal(await second, tools);
	assert.equal(c.lists, 1);
	assert.equal(c.closes, 0);
});

test("revoking permission before startup or during discovery prevents dispatch", async (t) => {
	let allowed = true;
	const { pool, connections } = setup(t, 1, () => allowed);
	const opening = pool.connect("server");
	allowed = false;
	await rejectsCode(opening, "denied");
	assert.equal(connections[0]!.connects, 0);
	allowed = true;
	const c = await ready(pool, connections);
	const call = pool.callTool("server", "echo");
	allowed = false;
	c.listGate.resolve(tools);
	await rejectsCode(call, "denied");
	assert.equal(c.calls.length, 0);
});

test("HTTP snapshots expire without idle traffic and cannot authorize a stale menu call", async (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const c = new FakeConnection();
	const pool = new McpServerPool("/synthetic", async () => c);
	pool.setServers([{ name: "server", scope: "project", source: "test", config: { url: "https://example.test" } }]);
	c.connectGate.resolve();
	c.closeGate.resolve();
	t.after(() => pool.closeAll());
	const snapshot = await catalog(pool, c);
	now += 60_001;
	assert.equal(pool.list()[0]?.toolCount, undefined);
	await rejectsCode(pool.callTool("server", "echo", {}, undefined, snapshot), "unavailable");
	assert.equal(c.lists, 1);
	assert.equal(c.calls.length, 0);
	c.listGate = deferred<McpTool[]>();
	c.listGate.resolve([{ name: "replacement" }]);
	await rejectsCode(pool.callTool("server", "echo"), "denied");
	assert.equal(c.lists, 2);
});

test("incomplete shutdown quarantines the slot and never reports successful closeAll", async () => {
	const c = new FakeConnection();
	const pool = new McpServerPool("/synthetic", async () => c);
	pool.setServers([{ name: "server", scope: "project", source: "test", config: { command: "unused" } }]);
	c.connectGate.resolve();
	await pool.connect("server");
	const stop = pool.stop("server");
	await tick();
	c.closeGate.reject(new Error("private diagnostic"));
	await assert.rejects(stop, /shutdown incomplete/);
	assert.equal(pool.list()[0]?.state, "stopping");
	await rejectsCode(pool.connect("server"), "unavailable");
	await assert.rejects(pool.closeAll(), /shutdown incomplete/);
	assert.equal(c.connects, 1);
	assert.equal(c.closes, 1);
});

test("timeout returns before a slow close; only confirmed teardown unlocks reconnection", async (t) => {
	const { pool, connections } = setup(t, 0.025);
	const c = await ready(pool, connections);
	await catalog(pool, c);
	const start = performance.now();
	await rejectsCode(pool.callTool("server", "echo"), "timeout", true);
	assert.ok(performance.now() - start < 2000);
	await rejectsCode(pool.connect("server"), "unavailable");
	c.closeGate.resolve();
	await tick();
	assert.equal(pool.list()[0]?.state, "failed");
	assert.notEqual(await ready(pool, connections), c);
});

test("startup, discovery and dispatched calls are bounded even when the connection hangs", async (t) => {
	for (const phase of ["startup", "discovery", "call"] as const) {
		await t.test(phase, async (t) => {
			const { pool, connections } = setup(t, 0.025);
			const opening = pool.connect("server");
			await tick();
			const c = connections[0]!;
			c.closeGate.resolve();
			if (phase !== "startup") c.connectGate.resolve();
			if (phase === "startup") {
				await rejectsCode(opening, "timeout");
			} else {
				await opening;
				if (phase === "discovery") await rejectsCode(pool.listTools("server"), "timeout");
				else {
					await catalog(pool, c);
					await rejectsCode(pool.callTool("server", "echo"), "timeout", true);
					assert.equal(c.calls.length, 1);
				}
			}
			assert.equal(c.closes, 1);
		});
	}
});

test("onClose, stop and closeAll share one close; repeated close stays idempotent", async (t) => {
	const { pool, connections } = setup(t);
	const c = await ready(pool, connections);
	c.closed();
	const stop = pool.stop("server");
	const all = pool.closeAll();
	await tick();
	assert.equal(c.closes, 1);
	c.closeGate.resolve();
	await Promise.all([stop, all, pool.closeAll()]);
	assert.equal(c.closes, 1);
});

test("an unexpected idle close is visible and cannot restart a server", async (t) => {
	const { pool, connections } = setup(t);
	const c = await ready(pool, connections);
	c.closeGate.resolve();
	c.closed();
	await tick();
	assert.equal(pool.list()[0]?.state, "failed");
	assert.match(pool.list()[0]?.error ?? "", /closed unexpectedly/);
	assert.equal(connections.length, 1);
	await pool.stop("server");
	assert.equal(pool.list()[0]?.state, "stopped");
});

test("late old-generation events cannot invalidate or close the new connection", async (t) => {
	const { pool, connections } = setup(t);
	const old = await ready(pool, connections);
	const lateClose = [...old.closeListeners][0]!;
	const lateChange = [...old.changeListeners][0]!;
	old.closeGate.resolve();
	await pool.stop("server");
	const current = await ready(pool, connections);
	const snapshot = await catalog(pool, current);
	lateClose(); lateChange();
	await tick();
	assert.strictEqual(pool.cachedTools("server"), snapshot);
	assert.equal(pool.list()[0]!.state, "running");
	assert.equal(current.closes, 0);
});

test("failed connection can be explicitly reconnected", async (t) => {
	const { pool, connections } = setup(t);
	const opening = pool.connect("server");
	await tick();
	const old = connections[0]!;
	old.closeGate.resolve();
	old.connectGate.reject(new Error("synthetic failure"));
	await rejectsCode(opening, "failed");
	assert.equal(pool.list()[0]!.state, "failed");
	const current = await ready(pool, connections);
	assert.notStrictEqual(current, old);
	assert.equal(pool.list()[0]!.state, "running");
	assert.equal(pool.list()[0]!.error, undefined);
});

test("stop racing discovery prevents dispatch", async (t) => {
	const { pool, connections } = setup(t);
	const c = await ready(pool, connections);
	c.closeGate.resolve();
	const call = pool.callTool("server", "echo");
	const stopped = pool.stop("server");
	c.listGate.resolve(tools);
	await assert.rejects(call);
	await stopped;
	assert.equal(c.calls.length, 0);
});

test("stale menu snapshot and unadvertised tools cannot send requests", async (t) => {
	const { pool, connections } = setup(t);
	const c = await ready(pool, connections);
	const snapshot = await catalog(pool, c);
	await rejectsCode(pool.callTool("server", "hidden"), "denied");
	c.changed();
	await rejectsCode(pool.callTool("server", "echo", {}, undefined, snapshot), "unavailable");
	assert.equal(c.calls.length, 0);
	assert.equal(c.lists, 1, "stale menu must not trigger discovery either");
});

test("cancel or disconnect after dispatch reports unknown outcome without replay", async (t) => {
	for (const mode of ["cancelled", "disconnected"] as const) {
		await t.test(mode, async (t) => {
			const { pool, connections } = setup(t);
			const c = await ready(pool, connections);
			await catalog(pool, c);
			c.closeGate.resolve();
			const controller = new AbortController();
			const call = pool.callTool("server", "echo", { value: 1 }, controller.signal);
			await tick();
			assert.equal(c.calls.length, 1);
			if (mode === "cancelled") controller.abort(); else c.closed();
			await rejectsCode(call, mode, true);
			assert.equal(c.calls[0]!.signal.aborted, true);
			c.callGate.resolve(result);
			await tick();
			assert.equal(c.calls.length, 1);
			assert.equal(connections.length, 1);
		});
	}
});

test("a factory that resolves after startup timeout must not start its dormant handle", async (t) => {
	const factory = deferred<Connection>();
	const c = new FakeConnection();
	const pool = new McpServerPool("/synthetic", () => factory.promise);
	pool.setServers([{ name: "server", scope: "project", source: "synthetic", config: { command: "unused", timeout: 0.025 } }]);
	t.after(() => pool.closeAll());
	await rejectsCode(pool.connect("server"), "timeout");
	factory.resolve(c);
	await tick();
	assert.equal(c.connects, 0);
	assert.equal(c.lists, 0);
	assert.equal(c.calls.length, 0);
});

test("last discovery waiter cancelling closes the connection and discards late tools", async (t) => {
	const { pool, connections } = setup(t);
	const c = await ready(pool, connections);
	c.closeGate.resolve();
	const controller = new AbortController();
	const listing = pool.listTools("server", controller.signal);
	controller.abort();
	await rejectsCode(listing, "cancelled");
	c.listGate.resolve(tools);
	await tick();
	assert.equal(c.closes, 1);
	assert.equal(pool.cachedTools("server"), undefined);
	assert.equal(pool.list()[0]!.state, "stopped");
});
