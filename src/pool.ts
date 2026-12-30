import { createConnection } from "./pi-mcp.ts";
import { GatewayError, type Connection, type McpCallToolResult, type McpTool, type ServerDefinition, type ServerStatus } from "./types.ts";

export const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const MAX_LIVE = 16;
const MAX_OPERATIONS = 32;
const HTTP_CACHE_MS = 60_000;
const INCOMPLETE = "MCP shutdown incomplete. Check the server process.";

interface Discovery {
	controller: AbortController;
	work: Promise<McpTool[]>;
	waiters: number;
}

interface Slot {
	definition: ServerDefinition;
	life: AbortController;
	opening?: Promise<void>;
	connection?: Connection;
	unsubscribe?: () => void;
	listing?: Discovery;
	catalog?: McpTool[];
	expires?: number;
	revision: number;
	closing?: Promise<void>;
	users: number;
	calls: number;
}

function check(signal?: AbortSignal): void {
	if (signal?.aborted) throw new GatewayError("cancelled", "MCP operation cancelled.");
}

/** An individual waiter can leave without cancelling a shared operation. */
async function wait<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return work;
	const { promise, reject } = Promise.withResolvers<never>();
	const abort = () => reject(new GatewayError("cancelled", "MCP operation cancelled."));
	signal.addEventListener("abort", abort, { once: true });
	if (signal.aborted) abort();
	try {
		return await Promise.race([work, promise]);
	} finally {
		signal.removeEventListener("abort", abort);
	}
}

// The MCP client's request timer does not cover imports, transport startup, notifications or all pages together.
async function bounded<T>(ms: number, signals: AbortSignal[], run: (signal: AbortSignal) => Promise<T>): Promise<T> {
	const timer = new AbortController();
	const signal = AbortSignal.any([...signals, timer.signal]);
	const timeout = setTimeout(() => timer.abort(), ms);
	try {
		check(signal);
		return await wait(run(signal), signal);
	} catch (error) {
		if (timer.signal.aborted || (error instanceof Error && error.name === "McpTimeoutError")) {
			throw new GatewayError("timeout", "MCP operation timed out.");
		}
		throw error;
	} finally {
		clearTimeout(timeout);
	}
}

// Reject common argument mistakes without evaluating server-provided regexes, refs or code.
// The server remains responsible for full JSON Schema validation.
function checkArguments(schema: unknown, args: Record<string, unknown>): void {
	if (!schema || typeof schema !== "object") return;
	const { required, properties, additionalProperties } = schema as Record<string, unknown>;
	const invalid = () => { throw new GatewayError("invalid", "Arguments do not match the tool inputSchema. Nothing sent."); };
	if (Array.isArray(required) && required.some((key) => typeof key === "string" && !Object.hasOwn(args, key))) invalid();
	if (!properties || typeof properties !== "object") return;
	for (const [key, value] of Object.entries(args)) {
		if (!Object.hasOwn(properties, key)) {
			if (additionalProperties === false && !("patternProperties" in schema)) invalid();
			continue;
		}
		const rule = (properties as Record<string, unknown>)[key];
		if (!rule || typeof rule !== "object" || !("type" in rule)) continue;
		const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
		const types = Array.isArray(rule.type) ? rule.type : [rule.type];
		if (!types.includes(actual) && !(Number.isInteger(value) && types.includes("integer"))) invalid();
	}
}

function timeout(slot: Slot): number {
	return (slot.definition.config.timeout ?? 60) * 1000;
}

function assertLive(slot: Slot, signal?: AbortSignal): void {
	check(signal);
	if (slot.life.signal.aborted) throw new GatewayError("disconnected", "MCP server disconnected or stopped.");
}

/** Session owner. One slot per live server, one connect and at most one discovery in flight per slot. */
export class McpServerPool {
	private readonly definitions = new Map<string, ServerDefinition>();
	private readonly slots = new Map<string, Slot>();
	private readonly failures = new Map<string, string>();
	private readonly factory: typeof createConnection;
	private readonly allowed: () => boolean;
	private shutdown?: Promise<void>;
	private initialized = false;
	readonly cwd: string;

	constructor(cwd: string, factory = createConnection, allowed = () => true) {
		this.cwd = cwd;
		this.factory = factory;
		this.allowed = allowed;
	}

	private authorize(): void {
		if (!this.allowed()) throw new GatewayError("denied", "MCP is unavailable for this session.");
	}

	setServers(defs: readonly ServerDefinition[]): void {
		if (this.initialized || this.shutdown) throw new GatewayError("invalid", "Use a new pool for a new configuration.");
		this.initialized = true;
		for (const def of defs) if (def.config.enabled !== false) this.definitions.set(def.name, def);
	}

	list(): ServerStatus[] {
		return [...this.definitions.values()].map(({ name, scope, source, config }) => {
			const slot = this.slots.get(name);
			const error = this.failures.get(name);
			return {
				name, scope, source, description: config.description, error,
				state: slot?.closing ? "stopping" : slot?.opening ? "starting" : slot ? "running" : error ? "failed" : "stopped",
				toolCount: this.cachedTools(name)?.length, discovering: !!slot?.listing, activeCalls: slot?.calls ?? 0,
			};
		});
	}

	cachedTools(name: string): readonly McpTool[] | undefined {
		const slot = this.slots.get(name);
		return slot?.expires !== undefined && performance.now() >= slot.expires ? undefined : slot?.catalog;
	}

	private definition(name: string): ServerDefinition {
		if (this.shutdown) throw new GatewayError("unavailable", "The MCP pool is closed.");
		this.authorize();
		const definition = this.definitions.get(name);
		if (!definition) throw new GatewayError("denied", `MCP server "${name}" is not configured for this project.`);
		return definition;
	}

	private async open(slot: Slot): Promise<void> {
		const { name } = slot.definition;
		try {
			await bounded(timeout(slot), [slot.life.signal], async (signal) => {
				const client = await this.factory(this.cwd, slot.definition);
				// The factory only constructs a dormant handle. A late import must never spawn.
				check(signal);
				this.authorize();
				slot.connection = client;
				const offClose = client.onClose(() => {
					if (!slot.life.signal.aborted) void this.retire(slot, slot.opening ? "Connection failed." : "Connection closed unexpectedly.");
				});
				const offChange = client.onToolsChanged(() => {
					slot.revision++;
					slot.catalog = undefined;
				});
				slot.unsubscribe = () => { offChange(); offClose(); };
				await client.connect();
			});
			assertLive(slot);
			slot.opening = undefined;
		} catch (error) {
			const detail = error instanceof GatewayError && error.code !== "cancelled" ? error.message : "Check configuration and server availability.";
			const message = `MCP server "${name}" failed to connect: ${detail}`;
			const cleanup = this.retire(slot, message);
			if (error instanceof GatewayError && (error.code === "timeout" || error.code === "denied")) throw error;
			await cleanup;
			throw new GatewayError("failed", message);
		}
	}

	private async use<T>(name: string, signal: AbortSignal | undefined, run: (slot: Slot) => Promise<T>): Promise<T> {
		check(signal);
		const definition = this.definition(name);
		let slot = this.slots.get(name);
		if (slot?.closing) throw new GatewayError("unavailable", "MCP server is stopping.");
		if (!slot) {
			if (this.slots.size >= MAX_LIVE) throw new GatewayError("unavailable", "Stop another server before connecting more.");
			slot = { definition, life: new AbortController(), revision: 0, users: 0, calls: 0 };
			this.slots.set(name, slot);
			this.failures.delete(name);
			slot.opening = this.open(slot);
		}
		if (slot.users >= MAX_OPERATIONS) throw new GatewayError("unavailable", "MCP server is busy.");
		slot.users++;
		try {
			if (slot.opening) await wait(slot.opening, signal);
			assertLive(slot, signal);
			return await run(slot);
		} finally {
			slot.users--;
			if (!slot.users && signal?.aborted && slot.opening) void this.retire(slot);
		}
	}

	connect(name: string, signal?: AbortSignal): Promise<void> {
		return this.use(name, signal, async () => {});
	}

	private async discover(slot: Slot, controller: AbortController): Promise<McpTool[]> {
		const revision = slot.revision;
		try {
			const tools = await bounded(timeout(slot), [slot.life.signal, controller.signal], (signal) => slot.connection!.listTools(signal));
			assertLive(slot, controller.signal);
			if (slot.revision !== revision) throw new GatewayError("unavailable", "Tool list changed during discovery. Discover again.");
			const names = new Set(tools.map((item) => item.name));
			if (names.size !== tools.length || tools.some((item) => !TOOL_NAME.test(item.name))) {
				throw new GatewayError("invalid", "MCP returned unsupported or duplicate tool names.");
			}
			slot.catalog = tools;
			if ("url" in slot.definition.config) slot.expires = performance.now() + HTTP_CACHE_MS;
			return tools;
		} catch (error) {
			if (error instanceof GatewayError && (error.code === "unavailable" || error.code === "invalid")) throw error;
			const failure = error instanceof GatewayError && error.code !== "cancelled" ? error : new GatewayError("failed", "MCP tool discovery failed.");
			if (!controller.signal.aborted && !slot.calls) void this.retire(slot, failure.message);
			throw failure;
		} finally {
			if (slot.listing?.controller === controller) slot.listing = undefined;
		}
	}

	private async tools(slot: Slot, signal?: AbortSignal, refresh = false): Promise<McpTool[]> {
		this.authorize();
		if (refresh || !this.cachedTools(slot.definition.name)) slot.catalog = undefined;
		if (slot.catalog) return slot.catalog;
		if (!slot.listing) {
			const controller = new AbortController();
			slot.listing = { controller, waiters: 0, work: this.discover(slot, controller) };
		}
		const listing = slot.listing;
		listing.waiters++;
		try {
			const tools = await wait(listing.work, signal);
			assertLive(slot, signal);
			return tools;
		} finally {
			listing.waiters--;
			if (!listing.waiters && signal?.aborted && slot.listing === listing) {
				slot.listing = undefined;
				listing.controller.abort();
				if (slot.users === 1) void this.retire(slot);
			}
		}
	}

	listTools(name: string, signal?: AbortSignal, refresh = false): Promise<McpTool[]> {
		return this.use(name, signal, (slot) => this.tools(slot, signal, refresh));
	}

	async callTool(name: string, tool: string, args: Record<string, unknown> = {}, signal?: AbortSignal, expected?: readonly McpTool[]): Promise<McpCallToolResult> {
		if (expected && expected !== this.cachedTools(name)) throw new GatewayError("unavailable", "Tool list changed. Browse again.");
		return this.use(name, signal, async (slot) => {
			const tools = expected ?? await this.tools(slot, signal);
			assertLive(slot, signal);
			this.authorize();
			if (this.cachedTools(name) !== tools) throw new GatewayError("unavailable", "Tool list changed. Browse again.");
			const target = tools.find((item) => item.name === tool);
			if (!target) throw new GatewayError("denied", `MCP server "${name}" has no tool "${tool}".`);
			checkArguments(target.inputSchema, args);
			slot.calls++;
			try {
				const result = await bounded(timeout(slot), signal ? [signal, slot.life.signal] : [slot.life.signal],
					(request) => slot.connection!.callTool(tool, args, request));
				assertLive(slot, signal);
				return result;
			} catch (error) {
				if (error instanceof GatewayError && error.code === "rejected") throw error;
				const code = signal?.aborted ? "cancelled" : error instanceof GatewayError && error.code === "timeout" ? "timeout"
					: slot.life.signal.aborted ? "disconnected" : "failed";
				const reason = { cancelled: "cancelled", timeout: "timed out", disconnected: "disconnected", failed: "failed" }[code];
				// A single request failure must not tear down unrelated in-flight RPCs.
				if (slot.users === 1 || slot.closing) {
					const cleanup = this.retire(slot, code === "cancelled" ? undefined : `Last call ${reason}.`);
					if (code === "failed" || code === "disconnected") await cleanup;
				}
				throw new GatewayError(code, `MCP call ${reason} after dispatch. Remote outcome unknown; do not retry automatically.`, true);
			} finally {
				slot.calls--;
			}
		});
	}

	private retire(slot: Slot, failure?: string): Promise<void> {
		if (slot.closing) return slot.closing;
		const { name } = slot.definition;
		// Install the shared close promise before abort or close can synchronously re-enter.
		slot.closing = Promise.resolve().then(async () => {
			const finish = () => {
				if (this.slots.get(name) !== slot) return;
				this.slots.delete(name);
				this.failures.delete(name);
				if (failure && !this.shutdown) this.failures.set(name, failure);
			};
			try {
				if (!slot.connection) return finish();
				await bounded(4000, [], () => slot.connection!.close().then(finish));
			} catch {
				// A timeout is not proof of exit. Keep the slot quarantined until a late close settles.
				if (this.slots.get(name) === slot) this.failures.set(name, INCOMPLETE);
			}
		});
		slot.catalog = undefined;
		slot.unsubscribe?.();
		slot.life.abort();
		return slot.closing;
	}

	async stop(name: string): Promise<void> {
		this.definition(name);
		const slot = this.slots.get(name);
		if (!slot) { this.failures.delete(name); return; }
		await this.retire(slot);
		const error = this.failures.get(name);
		if (error) throw new GatewayError("failed", error);
	}

	closeAll(): Promise<void> {
		this.shutdown ??= Promise.all([...this.slots.values()].map((slot) => this.retire(slot))).then(() => {
			if (this.slots.size) throw new GatewayError("failed", INCOMPLETE);
			this.failures.clear();
		});
		return this.shutdown;
	}
}
