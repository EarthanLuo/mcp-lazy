import { Type } from "typebox";
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadLazyMcpConfig } from "./src/config.ts";
import { McpServerPool } from "./src/pool.ts";
import type { LoadedConfig, McpCallToolResult, McpContentBlock, McpTool } from "./src/types.ts";

const MAX_COMMAND_OUTPUT = 4000;
const MAX_DESCRIPTION_CHARS = 120;

type PiContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

interface McpToolParams {
	action: string;
	server?: string;
	tool?: string;
	args?: unknown;
}

const McpParameters = Type.Object({
	action: Type.String({
		enum: ["list", "tools", "call", "stop"],
		description: "list: server status (starts nothing); tools: list a server's tools; call: call one tool; stop: close a server",
	}),
	server: Type.Optional(Type.String({ description: "MCP server name (tools, call, stop)" })),
	tool: Type.Optional(Type.String({ description: "MCP tool name (call)" })),
	args: Type.Optional(Type.Any({ description: "JSON object of tool arguments (call)" })),
}, { additionalProperties: false });

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function firstLine(text: string | undefined): string {
	if (!text) return "";
	const line = text.split(/\r?\n/).find((entry) => entry.trim().length > 0)?.trim() ?? "";
	return line.length <= MAX_DESCRIPTION_CHARS ? line : `${line.slice(0, MAX_DESCRIPTION_CHARS - 1)}…`;
}

function capOutput(text: string): string {
	if (text.length <= MAX_COMMAND_OUTPUT) return text;
	return `${text.slice(0, MAX_COMMAND_OUTPUT)}\n... (truncated ${text.length - MAX_COMMAND_OUTPUT} chars)`;
}

function formatStatus(pool: McpServerPool | undefined, loaded: LoadedConfig | undefined): string {
	if (!pool || !loaded) return "MCP config is not loaded for this session yet.";
	const statuses = pool.list();
	const lines: string[] = [`MCP servers (${statuses.length} selected, lazy start):`];
	if (statuses.length === 0) lines.push("  none selected for this project");
	for (const status of statuses) {
		const parts = [`  ${status.name}: ${status.state}`];
		if (status.toolCount !== undefined) parts.push(`(${status.toolCount} tools)`);
		if (status.description) parts.push(`- ${status.description}`);
		lines.push(parts.join(" "));
		lines.push(`    scope: ${status.scope}, source: ${status.source}`);
		if (status.error) lines.push(`    error: ${status.error}`);
	}
	if (loaded.notes.length > 0) {
		lines.push("Notes:");
		for (const note of loaded.notes) lines.push(`  - ${note}`);
	}
	if (loaded.errors.length > 0) {
		lines.push("Config errors:");
		for (const error of loaded.errors) lines.push(`  - ${error}`);
	}
	return lines.join("\n");
}

function formatTools(server: string, tools: readonly McpTool[]): string {
	if (tools.length === 0) return `MCP server "${server}" exposes no tools.`;
	const lines = [`MCP server "${server}" exposes ${tools.length} tool${tools.length === 1 ? "" : "s"}:`];
	for (const tool of tools) {
		const description = firstLine(tool.description);
		lines.push(description ? `- ${tool.name}: ${description}` : `- ${tool.name}`);
	}
	return lines.join("\n");
}

function blockToPiContent(block: McpContentBlock): PiContent {
	if (block.type === "text" && typeof block.text === "string") return { type: "text", text: block.text };
	if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
		return { type: "image", data: block.data, mimeType: block.mimeType };
	}
	return { type: "text", text: JSON.stringify(block) };
}

function toPiContent(result: McpCallToolResult): PiContent[] {
	const content = (result.content ?? []).map(blockToPiContent);
	if (content.length > 0) return content;
	if (result.structuredContent !== undefined) return [{ type: "text", text: JSON.stringify(result.structuredContent) }];
	return [{ type: "text", text: "(empty result)" }];
}

function contentToText(content: readonly PiContent[]): string {
	return content.map((item) => (item.type === "text" ? item.text : `[image ${item.mimeType}]`)).join("\n");
}

function buildToolDescription(loaded: LoadedConfig): string {
	const lines = [
		"Lazy MCP gateway. Servers start on first use and stay connected until stopped or the session ends.",
		"Actions: list (server status, starts nothing), tools (list a server's tools), call (call one tool), stop (close a server).",
	];
	if (loaded.servers.length === 0) {
		lines.push("No MCP servers are selected for this project.");
	} else {
		lines.push("Selected servers:");
		for (const def of loaded.servers) {
			const description = firstLine(def.config.description);
			lines.push(description ? `- ${def.name}: ${description}` : `- ${def.name}`);
		}
	}
	if (loaded.errors.length > 0) lines.push(`${loaded.errors.length} config error(s); see /mcp status.`);
	return lines.join("\n");
}

function errorResult(message: string, details: Record<string, unknown>) {
	return {
		content: [{ type: "text" as const, text: message }],
		details: { ...details, isError: true },
		isError: true,
	};
}

async function executeMcpTool(pool: McpServerPool, loaded: LoadedConfig, params: McpToolParams) {
	const action = params.action;
	try {
		if (action === "list") {
			return {
				content: [{ type: "text" as const, text: formatStatus(pool, loaded) }],
				details: { servers: pool.list() },
			};
		}
		if (action === "tools") {
			if (!params.server) return errorResult("The tools action requires a server name.", { action });
			const tools = await pool.listTools(params.server);
			return {
				content: [{ type: "text" as const, text: formatTools(params.server, tools) }],
				details: { server: params.server, tools: tools.map((tool) => tool.name), isError: false },
			};
		}
		if (action === "call") {
			if (!params.server) return errorResult("The call action requires a server name.", { action });
			if (!params.tool) return errorResult("The call action requires a tool name.", { server: params.server });
			let args: Record<string, unknown> = {};
			if (params.args !== undefined) {
				if (!isPlainObject(params.args)) {
					return errorResult(`MCP tool args for "${params.server}/${params.tool}" must be a JSON object.`, {
						server: params.server,
						tool: params.tool,
					});
				}
				args = params.args;
			}
			const result = await pool.callTool(params.server, params.tool, args);
			const isError = result.isError === true;
			let content = toPiContent(result);
			if (isError && content.every((item) => item.type === "text" && (item.text.trim() === "" || item.text === "(empty result)"))) {
				content = [{ type: "text", text: `MCP tool "${params.server}/${params.tool}" reported an error with no message.` }];
			}
			return {
				content,
				details: { server: params.server, tool: params.tool, isError },
				...(isError ? { isError: true } : {}),
			};
		}
		if (action === "stop") {
			if (!params.server) return errorResult("The stop action requires a server name.", { action });
			await pool.stop(params.server);
			return {
				content: [{ type: "text" as const, text: `Stopped MCP server "${params.server}".` }],
				details: { server: params.server, isError: false },
			};
		}
		return errorResult(`Unknown MCP action "${action}".`, { action });
	} catch (error) {
		return errorResult(errorMessage(error), { server: params.server, tool: params.tool });
	}
}

const COMMAND_USAGE = "Usage: /mcp [status | tools <server> | call <server> <tool> [json-args] | stop <server>]";

export default function registerMcpLazyExtension(pi: ExtensionAPI): void {
	let pool: McpServerPool | undefined;
	let loaded: LoadedConfig | undefined;

	const requirePool = (): McpServerPool => {
		if (!pool) throw new Error("MCP config is not loaded for this session yet.");
		return pool;
	};

	pi.registerCommand("mcp", {
		description: "Lazy MCP: status, tools <server>, call <server> <tool> [json-args], stop <server>",
		handler: async (rawArgs, ctx) => {
			const args = rawArgs.trim();
			try {
				if (args === "" || args === "status") {
					ctx.ui.notify(formatStatus(pool, loaded), "info");
					return;
				}
				const toolsMatch = /^tools\s+(\S+)$/.exec(args);
				if (toolsMatch) {
					const server = toolsMatch[1]!;
					const tools = await requirePool().listTools(server);
					ctx.ui.notify(capOutput(formatTools(server, tools)), "info");
					return;
				}
				const callMatch = /^call\s+(\S+)\s+(\S+)(?:\s+([\s\S]+))?$/.exec(args);
				if (callMatch) {
					const server = callMatch[1]!;
					const tool = callMatch[2]!;
					let toolArgs: Record<string, unknown> = {};
					const rawJson = callMatch[3]?.trim();
					if (rawJson) {
						let parsed: unknown;
						try {
							parsed = JSON.parse(rawJson);
						} catch (error) {
							ctx.ui.notify(`Invalid JSON args: ${errorMessage(error)}`, "error");
							return;
						}
						if (!isPlainObject(parsed)) {
							ctx.ui.notify("JSON args must be an object.", "error");
							return;
						}
						toolArgs = parsed;
					}
					const result = await requirePool().callTool(server, tool, toolArgs);
					const isError = result.isError === true;
					ctx.ui.notify(capOutput(contentToText(toPiContent(result))), isError ? "error" : "info");
					return;
				}
				const stopMatch = /^stop\s+(\S+)$/.exec(args);
				if (stopMatch) {
					const server = stopMatch[1]!;
					await requirePool().stop(server);
					ctx.ui.notify(`Stopped MCP server "${server}".`, "info");
					return;
				}
				ctx.ui.notify(COMMAND_USAGE, "error");
			} catch (error) {
				ctx.ui.notify(errorMessage(error), "error");
			}
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		const nextLoaded = loadLazyMcpConfig({
			agentDir: getAgentDir(),
			cwd: ctx.cwd,
			projectTrusted: ctx.isProjectTrusted(),
			configDirName: CONFIG_DIR_NAME,
		});
		const previous = pool;
		if (previous) await previous.closeAll();
		const nextPool = new McpServerPool(ctx.cwd);
		nextPool.setServers(nextLoaded.servers);
		pool = nextPool;
		loaded = nextLoaded;

		pi.registerTool({
			name: "mcp",
			label: "MCP",
			description: buildToolDescription(nextLoaded),
			parameters: McpParameters,
			execute: async (_toolCallId, params, _signal, _onUpdate, _ctx) =>
				executeMcpTool(nextPool, nextLoaded, params as McpToolParams),
		});
	});

	pi.on("session_shutdown", async () => {
		const current = pool;
		pool = undefined;
		loaded = undefined;
		if (current) await current.closeAll();
	});
}
