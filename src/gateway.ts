import { limitContent, normalizeCall, type Outcome, type PiContent } from "./content.ts";
import { findMcpTool, formatStatus, formatToolDescription, formatTools } from "./format.ts";
import { MAX_COMMAND_PREVIEW_BYTES, MAX_MODEL_TEXT_BYTES, saveFullOutput } from "./output.ts";
import { McpServerPool, TOOL_NAME } from "./pool.ts";
import { GatewayError, type LoadedConfig, type McpTool, type PoolServerState } from "./types.ts";

export const MODEL_ACTIONS = ["list", "tools", "describe", "call", "stop"] as const;
export const MAX_ARGS_BYTES = 256 * 1024;
export interface McpToolParams {
	action: string;
	server?: string;
	tool?: string;
	args?: unknown;
}

interface ExecutionOptions {
	signal?: AbortSignal;
	caller?: "operator" | "model";
	/** Pin a menu selection to the snapshot the operator saw. Never reconnect to fulfill it. */
	catalog?: readonly McpTool[];
	maxTextBytes?: number;
	saveOutput?: (text: string) => Promise<string>;
}

export interface Details {
	version: 1;
	action: string;
	server?: string;
	tool?: string;
	outcome: Outcome;
	isError: boolean;
	code?: GatewayError["code"];
	before?: PoolServerState;
	after?: PoolServerState;
	servers?: number;
	tools?: number;
	omittedImages?: number;
	textBytes?: number;
	truncated?: true;
	saved?: boolean;
}
export interface GatewayResult { content: PiContent[]; details: Details; isError?: true }

function invalid(message: string): never {
	throw new GatewayError("invalid", message);
}

export function validateArgs(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value) ||
		(Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
		invalid("MCP tool args must be a JSON object.");
	}
	let json: string;
	try {
		json = JSON.stringify(value, (_key, item) => {
			if ((typeof item === "number" && !Number.isFinite(item)) || ["undefined", "function", "symbol"].includes(typeof item)) throw Error();
			return item;
		});
	} catch { invalid("MCP tool args must be valid JSON."); }
	if (Buffer.byteLength(json) > MAX_ARGS_BYTES) invalid("MCP tool args exceed 256 KiB.");
	return JSON.parse(json);
}

function parse(input: McpToolParams, operator: boolean) {
	const { action, server, tool, args } = input;
	if (![...MODEL_ACTIONS, ...(operator ? ["connect", "refresh"] : [])].includes(action)) invalid("Unknown MCP action.");
	if (Object.keys(input).some((key) => !["action", "server", "tool", "args"].includes(key))) invalid("Unknown MCP field.");
	if (action !== "list" && (typeof server !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(server))) {
		invalid(`The ${action} action requires a server name.`);
	}
	const needsTool = action === "describe" || action === "call";
	if (needsTool && (typeof tool !== "string" || !TOOL_NAME.test(tool))) invalid(`The ${action} action requires a tool name.`);
	if ((action === "list" && server !== undefined) || (!needsTool && tool !== undefined) || (action !== "call" && args !== undefined)) {
		invalid("Unexpected fields for this MCP action.");
	}
	return { action, server, tool, args: args === undefined ? {} : validateArgs(args) };
}

export function unavailable(message = "MCP is unavailable for this session."): GatewayResult {
	return { content: [{ type: "text", text: message }], isError: true,
		details: { version: 1, action: "unknown", outcome: "error", code: "denied", isError: true } };
}

/** Exactly one execution path. The output stage never receives an executable callback. */
export async function executeMcpTool(
	pool: McpServerPool, loaded: LoadedConfig, input: McpToolParams, options: ExecutionOptions = {},
): Promise<GatewayResult> {
	const { signal, catalog } = options;
	const preview = options.caller === "operator";
	const details: Details = { version: 1, action: "unknown", outcome: "ok", isError: false };
	let content: PiContent[];
	let dispatched = false;
	try {
		const { action, server, tool, args } = parse(input, !!preview);
		details.action = action;
		if (signal?.aborted) throw new GatewayError("cancelled", "MCP operation cancelled.");
		if (server) {
			const status = pool.list().find((item) => item.name === server);
			if (!status) throw new GatewayError("denied", "MCP server is not configured for this project.");
			details.server = server;
			details.before = status.state;
			if (tool) details.tool = tool;
		}
		const text = (value: string): PiContent[] => [{ type: "text", text: value }];
		if (action === "list") {
			const servers = pool.list();
			details.servers = servers.length;
			content = text(formatStatus(servers, loaded));
		} else if (action === "connect") {
			await pool.connect(server!, signal);
			content = text(`Connected to "${server}".`);
		} else if (action === "stop") {
			await pool.stop(server!);
			content = text(`Stopped MCP server "${server}".`);
		} else if (action === "call") {
			const result = await pool.callTool(server!, tool!, args, signal, catalog);
			dispatched = true;
			const normalized = normalizeCall(result, `${server}/${tool}`);
			details.outcome = normalized.outcome;
			if (normalized.omittedImages) details.omittedImages = normalized.omittedImages;
			content = normalized.content;
		} else {
			if (catalog && pool.cachedTools(server!) !== catalog) throw new GatewayError("unavailable", "Tool list changed. Browse again.");
			const tools = catalog ?? await pool.listTools(server!, signal, action === "refresh" || action === "tools");
			details.tools = tools.length;
			if (action === "describe") {
				const found = findMcpTool(tools, tool!);
				if (!found) throw new GatewayError("invalid", `MCP server "${server}" has no tool "${tool}".`);
				content = text(formatToolDescription(server!, found));
			} else {
				// The interactive picker reads the catalog directly. Do not save an unused duplicate listing.
				content = text(preview ? `${tools.length} tools discovered.` : formatTools(server!, tools));
			}
		}
	} catch (error) {
		const failure = error instanceof GatewayError ? error : new GatewayError("failed", dispatched
			? "MCP response unavailable after dispatch. Do not retry automatically." : "MCP operation failed.");
		details.code = failure.code;
		details.outcome = dispatched || failure.dispatched ? "unknown" : failure.code === "cancelled" ? "cancelled" : "error";
		content = [{ type: "text", text: failure.message }];
	}
	if (details.server) details.after = pool.list().find((status) => status.name === details.server)?.state;
	details.isError = details.outcome !== "ok";
	const { content: limitedContent, limited } = await limitContent(content, {
		preview, maxBytes: options.maxTextBytes ?? (preview ? MAX_COMMAND_PREVIEW_BYTES : MAX_MODEL_TEXT_BYTES),
		savingDisabled: preview || process.env.MCP_LAZY_NO_SAVE === "1",
		saveOutput: options.saveOutput ?? saveFullOutput,
	});
	details.textBytes = limited.totalBytes;
	if (limited.truncated) {
		details.truncated = true;
		details.saved = !!limited.fullOutputPath;
	}
	return { content: limitedContent, details, ...(details.isError ? { isError: true } : {}) };
}
