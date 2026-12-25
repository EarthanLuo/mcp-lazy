import { findMcpTool, formatStatus, formatToolDescription, formatTools } from "./format.ts";
import { MAX_MODEL_TEXT_BYTES, limitText, saveFullOutput, type LimitedText } from "./output.ts";
import type { McpServerPool } from "./pool.ts";
import type { LoadedConfig, McpCallToolResult, McpContentBlock } from "./types.ts";

export type PiContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export interface McpToolParams {
	action: string;
	server?: string;
	tool?: string;
	args?: unknown;
}

export interface McpToolExecutionOptions {
	maxTextBytes?: number;
	saveOutput?: (text: string) => Promise<string>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function safeJsonStringify(value: unknown): string {
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
}

function blockToPiContent(block: McpContentBlock): PiContent {
	if (block.type === "text" && typeof block.text === "string") return { type: "text", text: block.text };
	if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
		return { type: "image", data: block.data, mimeType: block.mimeType };
	}
	return { type: "text", text: safeJsonStringify(block) };
}

export function toPiContent(result: McpCallToolResult): PiContent[] {
	const content = (result.content ?? []).map(blockToPiContent);
	if (content.length > 0) return content;
	if (result.structuredContent !== undefined) {
		return [{ type: "text", text: safeJsonStringify(result.structuredContent) }];
	}
	return [{ type: "text", text: "(empty result)" }];
}

/** Flatten a call result for `/mcp` command previews without persisting image data. */
export function resultToPreviewText(result: McpCallToolResult): string {
	return toPiContent(result)
		.map((item) => (item.type === "text" ? item.text : `[image ${item.mimeType}]`))
		.join("\n");
}

async function limitToolText(text: string, options: McpToolExecutionOptions): Promise<LimitedText> {
	return limitText(text, {
		maxBytes: options.maxTextBytes ?? MAX_MODEL_TEXT_BYTES,
		saveOutput: options.saveOutput ?? saveFullOutput,
	});
}

function truncationDetails(limited: Pick<LimitedText, "truncated" | "fullOutputPath" | "saveError">): Record<string, unknown> {
	if (!limited.truncated) return {};
	return {
		truncated: true,
		...(limited.fullOutputPath ? { fullOutputPath: limited.fullOutputPath } : {}),
		...(limited.saveError ? { fullOutputError: limited.saveError } : {}),
	};
}

interface LimitedPiContent {
	content: PiContent[];
	truncated: boolean;
	fullOutputPath?: string;
	saveError?: string;
}

async function limitPiContent(content: PiContent[], options: McpToolExecutionOptions): Promise<LimitedPiContent> {
	const textBlocks = content.filter((item): item is { type: "text"; text: string } => item.type === "text");
	if (textBlocks.length === 0) return { content, truncated: false };
	const combined = textBlocks.map((item) => item.text).join("\n");
	const limited = await limitToolText(combined, options);
	if (!limited.truncated) return { content, truncated: false };
	return {
		content: [{ type: "text", text: limited.text }, ...content.filter((item) => item.type === "image")],
		truncated: true,
		...(limited.fullOutputPath ? { fullOutputPath: limited.fullOutputPath } : {}),
		...(limited.saveError ? { saveError: limited.saveError } : {}),
	};
}

async function toolErrorResult(message: string, details: Record<string, unknown>, options: McpToolExecutionOptions) {
	const limited = await limitToolText(message, options);
	return {
		content: [{ type: "text" as const, text: limited.text }],
		details: { ...details, isError: true, ...truncationDetails(limited) },
		isError: true,
	};
}

export async function executeMcpTool(
	pool: McpServerPool,
	loaded: LoadedConfig,
	params: McpToolParams,
	options: McpToolExecutionOptions = {},
) {
	const action = params.action;
	try {
		if (action === "list") {
			const statuses = pool.list();
			const limited = await limitToolText(formatStatus(statuses, loaded), options);
			return {
				content: [{ type: "text" as const, text: limited.text }],
				details: limited.truncated
					? { servers: statuses.length, ...truncationDetails(limited) }
					: { servers: statuses },
			};
		}
		if (action === "tools") {
			if (!params.server) return await toolErrorResult("The tools action requires a server name.", { action }, options);
			const tools = await pool.listTools(params.server);
			const limited = await limitToolText(formatTools(params.server, tools), options);
			return {
				content: [{ type: "text" as const, text: limited.text }],
				details: limited.truncated
					? { server: params.server, tools: tools.length, isError: false, ...truncationDetails(limited) }
					: { server: params.server, tools: tools.map((tool) => tool.name), isError: false },
			};
		}
		if (action === "describe") {
			if (!params.server) {
				return await toolErrorResult("The describe action requires a server name.", { action }, options);
			}
			if (!params.tool) {
				return await toolErrorResult("The describe action requires a tool name.", { server: params.server }, options);
			}
			const tools = await pool.listTools(params.server);
			const tool = findMcpTool(tools, params.tool);
			if (!tool) {
				return await toolErrorResult(
					`MCP server "${params.server}" has no tool "${params.tool}".`,
					{ server: params.server, tool: params.tool },
					options,
				);
			}
			const limited = await limitToolText(formatToolDescription(params.server, tool), options);
			return {
				content: [{ type: "text" as const, text: limited.text }],
				details: {
					server: params.server,
					tool: params.tool,
					isError: false,
					...truncationDetails(limited),
				},
			};
		}
		if (action === "call") {
			if (!params.server) return await toolErrorResult("The call action requires a server name.", { action }, options);
			if (!params.tool) {
				return await toolErrorResult("The call action requires a tool name.", { server: params.server }, options);
			}
			let args: Record<string, unknown> = {};
			if (params.args !== undefined) {
				if (!isPlainObject(params.args)) {
					return await toolErrorResult(
						`MCP tool args for "${params.server}/${params.tool}" must be a JSON object.`,
						{ server: params.server, tool: params.tool },
						options,
					);
				}
				args = params.args;
			}
			// Execute exactly once: never replay a side-effecting call to recover truncated output.
			const result = await pool.callTool(params.server, params.tool, args);
			const isError = result.isError === true;
			let content = toPiContent(result);
			if (isError && content.every((item) => item.type === "text" && (item.text.trim() === "" || item.text === "(empty result)"))) {
				content = [{ type: "text", text: `MCP tool "${params.server}/${params.tool}" reported an error with no message.` }];
			}
			const limited = await limitPiContent(content, options);
			return {
				content: limited.content,
				details: {
					server: params.server,
					tool: params.tool,
					isError,
					...truncationDetails(limited),
				},
				...(isError ? { isError: true } : {}),
			};
		}
		if (action === "stop") {
			if (!params.server) return await toolErrorResult("The stop action requires a server name.", { action }, options);
			await pool.stop(params.server);
			const limited = await limitToolText(`Stopped MCP server "${params.server}".`, options);
			return {
				content: [{ type: "text" as const, text: limited.text }],
				details: { server: params.server, isError: false, ...truncationDetails(limited) },
			};
		}
		return await toolErrorResult(`Unknown MCP action "${action}".`, { action }, options);
	} catch (error) {
		return await toolErrorResult(errorMessage(error), { server: params.server, tool: params.tool }, options);
	}
}
