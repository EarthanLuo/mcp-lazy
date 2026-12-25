export interface StdioServerConfig {
	command: string;
	args?: string[];
	env?: Record<string, string>;
	cwd?: string;
	timeout?: number;
	protocol?: string;
	description?: string;
	enabled?: boolean;
}

export interface HttpServerConfig {
	url: string;
	headers?: Record<string, string>;
	timeout?: number;
	protocol?: string;
	description?: string;
	enabled?: boolean;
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

export type PoolServerState = "stopped" | "starting" | "running" | "failed";

export interface ServerStatus {
	name: string;
	scope: "project" | "global";
	source: string;
	description?: string;
	state: PoolServerState;
	toolCount?: number;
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
	[key: string]: unknown;
}

export interface McpCallToolResult {
	content?: McpContentBlock[];
	structuredContent?: unknown;
	isError?: boolean;
}

export interface McpTransportLike {
	close(): Promise<void>;
	readonly stderr?: string;
}

export interface McpClientLike {
	readonly serverCapabilities?: { tools?: unknown };
	connect(transport: unknown): Promise<unknown>;
	listTools(): Promise<McpTool[]>;
	callTool(name: string, args?: Record<string, unknown>): Promise<McpCallToolResult>;
	close(): Promise<void>;
	onClose(listener: () => void): () => void;
}

export interface McpClientOptionsLike {
	name: string;
	version: string;
	protocol?: string;
	requestTimeoutMs?: number;
	connectTimeoutMs?: number;
	roots?: { uri: string; name: string }[];
}

export interface StdioTransportOptionsLike {
	command: string;
	args?: string[];
	cwd?: string;
	env?: Record<string, string>;
	stderr?: "pipe" | "inherit";
}

export interface StreamableHttpTransportOptionsLike {
	url: string;
	headers?: Record<string, string>;
}

export interface PiMcpModule {
	McpClient: new (options: McpClientOptionsLike) => McpClientLike;
	StdioTransport: new (options: StdioTransportOptionsLike) => McpTransportLike;
	StreamableHttpTransport: new (options: StreamableHttpTransportOptionsLike) => McpTransportLike;
}
