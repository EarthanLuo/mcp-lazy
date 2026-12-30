interface BaseConfig {
	timeout?: number;
	protocol?: string;
	description?: string;
	enabled?: boolean;
}

export interface StdioServerConfig extends BaseConfig {
	command: string;
	args?: string[];
	env?: Record<string, string>;
	cwd?: string;
}

export interface HttpServerConfig extends BaseConfig {
	url: string;
	headers?: Record<string, string>;
}

export type ServerConfig = StdioServerConfig | HttpServerConfig;

export interface ServerDefinition {
	name: string;
	config: ServerConfig;
	source: string;
	scope: "project" | "global";
}

export interface LoadedConfig {
	servers: ServerDefinition[];
	errors: string[];
	notes: string[];
}

export type PoolServerState = "stopped" | "starting" | "running" | "stopping" | "failed";

export interface ServerStatus {
	name: string;
	scope: "project" | "global";
	source: string;
	description?: string;
	state: PoolServerState;
	toolCount?: number;
	discovering?: boolean;
	activeCalls?: number;
	error?: string;
}

export interface McpTool {
	name: string;
	description?: string;
	inputSchema?: unknown;
	annotations?: unknown;
}

export interface McpContentBlock {
	type: string;
	text?: unknown;
	data?: unknown;
	mimeType?: unknown;
	resource?: unknown;
}

export interface McpCallToolResult {
	content?: McpContentBlock[];
	structuredContent?: unknown;
	isError?: boolean;
}

/** No transport escapes into the gateway or UI. The owner closes this handle once. */
export interface Connection {
	connect(): Promise<void>;
	listTools(signal: AbortSignal): Promise<McpTool[]>;
	callTool(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<McpCallToolResult>;
	onClose(callback: () => void): () => void;
	onToolsChanged(callback: () => void): () => void;
	close(): Promise<void>;
}

/** Only constant diagnostics and validated identifiers belong in this error. */
export class GatewayError extends Error {
	readonly code: "invalid" | "denied" | "rejected" | "cancelled" | "timeout" | "disconnected" | "failed" | "unavailable";
	readonly dispatched: boolean;

	constructor(code: GatewayError["code"], message: string, dispatched = false) {
		super(message);
		this.code = code;
		this.dispatched = dispatched;
	}
}
