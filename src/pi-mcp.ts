import { AsyncLocalStorage } from "node:async_hooks";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { McpFetch, McpTransport } from "@earendil-works/pi-mcp";
import { GatewayError, type Connection, type ServerDefinition } from "./types.ts";

function expandHome(value: string): string {
	if (value === "~") return homedir();
	if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) {
		return join(homedir(), value.slice(2));
	}
	return value;
}

function expand(values: Record<string, string> = {}): Record<string, string> {
	return Object.fromEntries(Object.entries(values).map(([key, raw]) => {
		if (raw.startsWith("!")) throw new GatewayError("invalid", "Shell expansion is disabled.");
		return [key, raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
			const value = process.env[name];
			if (!value) throw new GatewayError("unavailable", "A required environment variable is missing.");
			return value;
		})];
	}));
}

export function launchEnvironment(env?: Record<string, string>): Record<string, string> {
	const base: Record<string, string> = {};
	for (const key of ["PATH", "HOME", "USERPROFILE", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL"]) {
		const value = process.env[key];
		if (value) base[key] = value;
	}
	return { ...base, ...expand(env) };
}

// Pi MCP 1.12 may continue a stateless call or rediscover and send it again on -32020.
// Scope a single dispatch permit to this async call, not to the whole shared connection.
const permit = new AsyncLocalStorage<{ sent: boolean; signal: AbortSignal }>();
const rpcSignal = new AsyncLocalStorage<AbortSignal>();

function singleSend(transport: McpTransport): McpTransport {
	let closing: Promise<void> | undefined;
	// The pool allows one discovery at a time. Cap the aggregate before Pi concatenates pages.
	let listingId: number | string | undefined;
	let toolCount = 0, catalogBytes = 0;
	return {
		start: () => transport.start(),
		close: () => closing ??= transport.close(),
		onClose: (listener) => transport.onClose(listener),
		onMessage: (listener) => transport.onMessage((message) => {
			if ("result" in message && listingId !== undefined && String(message.id) === String(listingId)) {
				listingId = undefined;
				const result = message.result as { tools?: unknown } | null;
				if (Array.isArray(result?.tools)) {
					toolCount += result.tools.length;
					try { catalogBytes += Buffer.byteLength(JSON.stringify(result)); } catch { catalogBytes = Infinity; }
					if (toolCount > 2048 || catalogBytes > 4 * 1024 * 1024) {
						listener({ jsonrpc: "2.0", id: message.id, error: { code: -32600, message: "Catalog too large" } });
						return;
					}
				}
			}
			listener(message);
		}),
		onError: (listener) => transport.onError(listener),
		sendsHeaders: transport.sendsHeaders,
		setProtocolVersion: (version) => transport.setProtocolVersion?.(version),
		async send(message, options) {
			if ("method" in message && "id" in message) {
				const call = permit.getStore();
				if (call?.sent || (message.method === "tools/call" && !call)) throw new Error("MCP resend blocked");
				if (call) {
					call.signal.throwIfAborted();
					call.sent = true;
				}
				if (message.method === "tools/list") {
					listingId = message.id;
					if (!message.params || typeof message.params !== "object" || !("cursor" in message.params)) toolCount = catalogBytes = 0;
				}
			}
			// Pi aborts this signal on the matching JSON-RPC response. Bind even legacy
			// HTTP to it so a completed SSE response cannot keep a stream alive.
			if (transport.sendsHeaders && (!("method" in message) || message.method !== "notifications/initialized")) {
				await rpcSignal.run(options?.signal ?? AbortSignal.timeout(1000), () => transport.send(message, options));
			} else await transport.send(message, options);
		},
	};
}

const singleFetch: McpFetch = (input, init = {}) => {
	const request: RequestInit & { duplex?: "half" } = { ...init, redirect: "error" };
	if (typeof init.body === "string") {
		// A one-shot body also prevents fetch's transparent HTTP 421 retry.
		const bytes = Buffer.from(init.body);
		request.body = new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } });
		request.duplex = "half";
		const rpc = rpcSignal.getStore();
		if (rpc) request.signal = init.signal ? AbortSignal.any([rpc, init.signal]) : rpc;
	}
	return fetch(input, request);
};

/** Import the locked public client only on demand. Constructing a handle does not start it. */
export async function createConnection(cwd: string, { config }: ServerDefinition): Promise<Connection> {
	const { McpClient, McpError, StdioTransport, StreamableHttpTransport } = await import("@earendil-works/pi-mcp").catch(() => {
		throw new GatewayError("unavailable", "MCP client unavailable. Install the extension dependencies and reload Pi.");
	});
	const timeoutMs = (config.timeout ?? 60) * 1000;
	const client = new McpClient({
		name: "mcp-lazy", version: "0.2.0",
		protocol: config.protocol === "2026-07-28" ? config.protocol : "auto",
		requestTimeoutMs: timeoutMs, connectTimeoutMs: timeoutMs,
		roots: "url" in config ? undefined : [{ uri: pathToFileURL(cwd).href, name: basename(cwd) }],
	});
	const transport = singleSend("url" in config
		? new StreamableHttpTransport({
			url: config.url, headers: expand(config.headers), fetch: singleFetch,
			openGetStream: false, reconnect: { maxRetries: 0 },
		})
		: new StdioTransport({
			command: expandHome(config.command), args: config.args?.map(expandHome),
			cwd: resolve(cwd, expandHome(config.cwd ?? ".")),
			env: launchEnvironment(config.env), inheritEnv: false, stderr: "pipe", maxStderrBytes: 1,
		}));
	return {
		async connect() { await client.connect(transport); },
		async listTools(signal) { return client.serverCapabilities?.tools ? client.listTools({ signal }) : []; },
		async callTool(name, args, signal) {
			try {
				return await permit.run({ sent: false, signal }, () => client.callTool(name, args, { signal }));
			} catch (error) {
				if (error instanceof McpError) throw new GatewayError("rejected", "MCP request rejected. Remote outcome unknown; do not retry automatically.", true);
				throw error;
			}
		},
		onClose: (callback) => client.onClose(callback),
		onToolsChanged: (callback) => client.onNotification("notifications/tools/list_changed", callback),
		async close() {
			// connect() itself closes on handshake failure. Still wait for transport teardown.
			if (client.connectionState !== "closed") await client.close();
			await transport.close();
		},
	};
}
