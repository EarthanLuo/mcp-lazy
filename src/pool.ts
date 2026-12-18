import { execSync } from "node:child_process";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadPiMcp } from "./pi-mcp.ts";
import type {
	McpCallToolResult,
	McpClientLike,
	McpTool,
	McpTransportLike,
	ServerDefinition,
	ServerStatus,
} from "./types.ts";

interface RunningServer {
	client: McpClientLike;
	tools: McpTool[];
}

type ServerState =
	| { state: "stopped" }
	| { state: "starting"; promise: Promise<RunningServer> }
	| { state: "running"; client: McpClientLike; tools: McpTool[] }
	| { state: "failed"; error: string };

function expandHome(value: string): string {
	if (value === "~") return homedir();
	if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) {
		return join(homedir(), value.slice(2));
	}
	return value;
}

/** Expand a config value: whole-value "!command" runs a shell command, otherwise ${VAR} is replaced. */
function resolveConfigValue(raw: string, description: string): string {
	if (raw.startsWith("!")) {
		const command = raw.slice(1);
		try {
			return execSync(command, { shell: true, encoding: "utf8" }).trim();
		} catch (error) {
			const detail = error instanceof Error ? error.message.split(/\r?\n/)[0] : String(error);
			throw new Error(`Failed to resolve ${description} from shell command: ${command} (${detail})`);
		}
	}
	return raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
		const value = process.env[name];
		if (value === undefined || value === "") {
			throw new Error(`Failed to resolve ${description} from environment variable: ${name}`);
		}
		return value;
	});
}

function resolveEnv(env: Record<string, string> | undefined, serverName: string): Record<string, string> {
	const resolved: Record<string, string> = {};
	for (const [key, value] of Object.entries(env ?? {})) {
		resolved[key] = resolveConfigValue(value, `MCP server "${serverName}" env "${key}"`);
	}
	return resolved;
}

function resolveHeaders(headers: Record<string, string> | undefined, serverName: string): Record<string, string> {
	const resolved: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers ?? {})) {
		resolved[key] = resolveConfigValue(value, `MCP server "${serverName}" header "${key}"`);
	}
	return resolved;
}

async function closeQuietly(client?: McpClientLike, transport?: McpTransportLike): Promise<void> {
	if (client) {
		try {
			await client.close();
		} catch {
			// already closed or failed while closing
		}
	}
	if (transport) {
		try {
			await transport.close();
		} catch {
			// already closed or failed while closing
		}
	}
}

/** Lazy MCP connections: servers start on first use and stay connected until stopped or the pool closes. */
export class McpServerPool {
	private readonly definitions = new Map<string, ServerDefinition>();
	private readonly states = new Map<string, ServerState>();
	private closed = false;
	readonly cwd: string;

	constructor(cwd: string) {
		this.cwd = cwd;
	}

	/** Replace the configured servers. Later entries with the same name win. */
	setServers(defs: readonly ServerDefinition[]): void {
		this.definitions.clear();
		for (const def of defs) this.definitions.set(def.name, def);
		for (const name of [...this.states.keys()]) {
			if (!this.definitions.has(name)) this.states.delete(name);
		}
	}

	/** Current status of every configured server. Never starts anything. */
	list(): ServerStatus[] {
		return [...this.definitions.values()].map((def) => {
			const status: ServerStatus = {
				name: def.name,
				scope: def.scope,
				source: def.source,
				state: "stopped",
				...(def.config.description === undefined ? {} : { description: def.config.description }),
			};
			const current = this.states.get(def.name);
			if (current) {
				status.state = current.state;
				if (current.state === "running") status.toolCount = current.tools.length;
				if (current.state === "failed") status.error = current.error;
			}
			return status;
		});
	}

	/** Ensure the named server is connected, starting it on first use. Concurrent calls share one start. */
	async ensureRunning(name: string): Promise<RunningServer> {
		const def = this.definitions.get(name);
		if (!def) throw new Error(`MCP server "${name}" is not configured for this project.`);
		if (this.closed) throw new Error(`MCP server "${name}" cannot start: the MCP pool is closed.`);

		const current = this.states.get(name);
		if (current?.state === "running") return { client: current.client, tools: current.tools };
		if (current?.state === "starting") return current.promise;

		const promise = this.start(def);
		// Callers still see the rejection; this only prevents an unhandled rejection warning when nobody awaits.
		promise.catch(() => {});
		this.states.set(name, { state: "starting", promise });
		return promise;
	}

	async listTools(name: string): Promise<McpTool[]> {
		const running = await this.ensureRunning(name);
		return running.tools;
	}

	async callTool(name: string, tool: string, args: Record<string, unknown> = {}): Promise<McpCallToolResult> {
		const running = await this.ensureRunning(name);
		return running.client.callTool(tool, args);
	}

	/** Close one server and clear its state. Safe when the server is not running. */
	async stop(name: string): Promise<void> {
		const current = this.states.get(name);
		if (!current) return;
		if (current.state === "starting") {
			try {
				await current.promise;
			} catch {
				// the start recorded its own failure or was cancelled
			}
		}
		const latest = this.states.get(name);
		if (latest?.state === "running") {
			this.states.set(name, { state: "stopped" });
			await closeQuietly(latest.client);
			return;
		}
		if (latest?.state === "failed") this.states.set(name, { state: "stopped" });
	}

	/** Close every server, wait out starts in progress, and refuse later starts. */
	async closeAll(): Promise<void> {
		this.closed = true;
		const starts: Promise<unknown>[] = [];
		const clients: McpClientLike[] = [];
		for (const state of this.states.values()) {
			if (state.state === "starting") starts.push(state.promise.catch(() => {}));
			else if (state.state === "running") clients.push(state.client);
		}
		await Promise.all(starts);
		for (const state of this.states.values()) {
			if (state.state === "running") clients.push(state.client);
		}
		this.states.clear();
		await Promise.allSettled(clients.map((client) => closeQuietly(client)));
	}

	private async start(def: ServerDefinition): Promise<RunningServer> {
		const { name, config } = def;
		let client: McpClientLike | undefined;
		let transport: McpTransportLike | undefined;
		try {
			const mcp = await loadPiMcp();
			const timeoutMs = (config.timeout ?? 60) * 1000;
			if ("url" in config) {
				transport = new mcp.StreamableHttpTransport({
					url: config.url,
					headers: resolveHeaders(config.headers, name),
				});
			} else {
				transport = new mcp.StdioTransport({
					command: expandHome(config.command),
					args: config.args?.map(expandHome),
					cwd: resolve(this.cwd, expandHome(config.cwd ?? ".")),
					env: resolveEnv(config.env, name),
					stderr: "pipe",
				});
			}
			client = new mcp.McpClient({
				name: "pi",
				version: "0.1.0",
				protocol: config.protocol ?? "auto",
				requestTimeoutMs: timeoutMs,
				connectTimeoutMs: timeoutMs,
				roots: [{ uri: pathToFileURL(this.cwd).href, name: basename(this.cwd) }],
			});
			client.onClose(() => {
				const current = this.states.get(name);
				if (current?.state === "running" && current.client === client) {
					this.states.set(name, { state: "stopped" });
				}
			});
			await client.connect(transport);
			const tools = client.serverCapabilities?.tools ? await client.listTools() : [];
			if (this.closed) throw new Error(`MCP server "${name}" was closed before it finished starting`);
			const running: RunningServer = { client, tools };
			this.states.set(name, { state: "running", client, tools });
			return running;
		} catch (error) {
			await closeQuietly(client, transport);
			if (this.closed) {
				this.states.set(name, { state: "stopped" });
				throw error instanceof Error ? error : new Error(String(error));
			}
			const base = error instanceof Error ? error.message : String(error);
			const stderrTail = transport?.stderr?.trim().slice(-1000);
			const detail = stderrTail ? `${base}\n${stderrTail}` : base;
			const message = `MCP server "${name}" failed to connect: ${detail}`;
			this.states.set(name, { state: "failed", error: message });
			throw new Error(message);
		}
	}
}
