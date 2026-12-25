import { Type } from "typebox";
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadLazyMcpConfig } from "./src/config.ts";
import { buildToolDescription, findMcpTool, formatStatus, formatToolDescription, formatTools } from "./src/format.ts";
import { executeMcpTool, resultToPreviewText, type McpToolParams } from "./src/gateway.ts";
import { MAX_COMMAND_PREVIEW_BYTES, limitText, saveFullOutput } from "./src/output.ts";
import { McpServerPool } from "./src/pool.ts";
import type { LoadedConfig } from "./src/types.ts";

const McpParameters = Type.Object({
	action: Type.String({
		enum: ["list", "tools", "describe", "call", "stop"],
		description: "list: server status (starts nothing); tools: list a server's tools with compact parameter signatures; describe: show one tool's full inputSchema; call: call one tool; stop: close a server",
	}),
	server: Type.Optional(Type.String({ description: "MCP server name (tools, describe, call, stop)" })),
	tool: Type.Optional(Type.String({ description: "MCP tool name (describe, call)" })),
	args: Type.Optional(Type.Any({ description: "JSON object of tool arguments (call)" })),
}, { additionalProperties: false });

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function previewText(text: string): Promise<string> {
	const limited = await limitText(text, {
		maxBytes: MAX_COMMAND_PREVIEW_BYTES,
		saveOutput: saveFullOutput,
	});
	return limited.text;
}

const COMMAND_USAGE = "Usage: /mcp [status | tools <server> | describe <server> <tool> | call <server> <tool> [json-args] | stop <server>]";

export default function registerMcpLazyExtension(pi: ExtensionAPI): void {
	let pool: McpServerPool | undefined;
	let loaded: LoadedConfig | undefined;

	const requirePool = (): McpServerPool => {
		if (!pool) throw new Error("MCP config is not loaded for this session yet.");
		return pool;
	};

	pi.registerCommand("mcp", {
		description: "Lazy MCP: status, tools <server>, describe <server> <tool>, call <server> <tool> [json-args], stop <server>",
		handler: async (rawArgs, ctx) => {
			const args = rawArgs.trim();
			try {
				if (args === "" || args === "status") {
					ctx.ui.notify(await previewText(formatStatus(pool?.list(), loaded)), "info");
					return;
				}
				const toolsMatch = /^tools\s+(\S+)$/.exec(args);
				if (toolsMatch) {
					const server = toolsMatch[1]!;
					const tools = await requirePool().listTools(server);
					ctx.ui.notify(await previewText(formatTools(server, tools)), "info");
					return;
				}
				const describeMatch = /^describe\s+(\S+)\s+(\S+)$/.exec(args);
				if (describeMatch) {
					const server = describeMatch[1]!;
					const toolName = describeMatch[2]!;
					const tools = await requirePool().listTools(server);
					const tool = findMcpTool(tools, toolName);
					if (!tool) {
						ctx.ui.notify(await previewText(`MCP server "${server}" has no tool "${toolName}".`), "error");
						return;
					}
					ctx.ui.notify(await previewText(formatToolDescription(server, tool)), "info");
					return;
				}
				if (/^describe(?:\s|$)/.test(args)) {
					ctx.ui.notify("Usage: /mcp describe <server> <tool>", "error");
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
							ctx.ui.notify(await previewText(`Invalid JSON args: ${errorMessage(error)}`), "error");
							return;
						}
						if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
							ctx.ui.notify("JSON args must be an object.", "error");
							return;
						}
						toolArgs = parsed as Record<string, unknown>;
					}
					// Execute exactly once; preview truncation never replays the call.
					const result = await requirePool().callTool(server, tool, toolArgs);
					const isError = result.isError === true;
					ctx.ui.notify(await previewText(resultToPreviewText(result)), isError ? "error" : "info");
					return;
				}
				const stopMatch = /^stop\s+(\S+)$/.exec(args);
				if (stopMatch) {
					const server = stopMatch[1]!;
					await requirePool().stop(server);
					ctx.ui.notify(await previewText(`Stopped MCP server "${server}".`), "info");
					return;
				}
				ctx.ui.notify(COMMAND_USAGE, "error");
			} catch (error) {
				ctx.ui.notify(await previewText(errorMessage(error)), "error");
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
