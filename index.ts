import { Type } from "typebox";
import {
	CONFIG_DIR_NAME, getAgentDir,
	type ExtensionAPI, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { loadLazyMcpConfig } from "./src/config.ts";
import { recordedSummary, TOOL_DESCRIPTION } from "./src/format.ts";
import { executeMcpTool, MODEL_ACTIONS, unavailable, type McpToolParams } from "./src/gateway.ts";
import { showMenu } from "./src/menu.ts";
import { sanitizeText, truncateChars } from "./src/output.ts";
import { McpServerPool } from "./src/pool.ts";
import type { LoadedConfig, McpTool } from "./src/types.ts";

const parameters = Type.Object({
	action: Type.String({ enum: [...MODEL_ACTIONS] }),
	server: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: "Required except for list" })),
	tool: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: "For describe and call" })),
	args: Type.Optional(Type.Object({}, { additionalProperties: true, description: "Tool arguments for call" })),
}, { additionalProperties: false });

function load(ctx: ExtensionContext): LoadedConfig {
	const agentDir = getAgentDir();
	return loadLazyMcpConfig({ agentDir, cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted(), configDirName: CONFIG_DIR_NAME });
}

const child = () => process.env.PI_SUBAGENT_CHILD === "1";
const interactive = (ctx: ExtensionContext) => !child() && ctx.mode === "tui" && ctx.hasUI;

export default function registerMcpLazyExtension(pi: ExtensionAPI): void {
	let active: { pool: McpServerPool; loaded: LoadedConfig; trusted: boolean } | undefined;
	const close = async () => {
		const previous = active;
		active = undefined;
		await previous?.pool.closeAll();
	};
	function bind(ctx: ExtensionContext, loaded: LoadedConfig, trusted: boolean) {
		const pool: McpServerPool = new McpServerPool(ctx.cwd, undefined, () =>
			active?.pool === pool && trusted && !child() && ctx.isProjectTrusted() && pi.getActiveTools().includes("mcp"));
		pool.setServers(loaded.servers);
		active = { pool, loaded, trusted };
	}

	// This registration must exist at factory time, even in a child. Otherwise Pi may
	// silently substitute its eager built-in extension before session_start.
	pi.registerCommand("mcp", {
		description: "Browse project MCP servers, connect, discover tools or stop a server",
		async handler(raw, ctx) {
			const session = active;
			if (!interactive(ctx) || !session) {
				if (ctx.hasUI) ctx.ui.notify("MCP management requires the main interactive session.", "warning");
				return;
			}
			const { pool, loaded } = session;
			const alive = () => active === session && interactive(ctx) && pool.cwd === ctx.cwd && (!session.trusted || ctx.isProjectTrusted());
			await showMenu(ctx.ui, {
				alive, readOnly: process.env.MCP_LAZY_MENU_LIVE !== "1", list: () => pool.list(), cached: (name) => pool.cachedTools(name),
				async run(params: McpToolParams, signal: AbortSignal, catalog?: readonly McpTool[]) {
					if (!alive() || (params.action !== "list" && (!ctx.isProjectTrusted() || !pi.getActiveTools().includes("mcp")))) {
						return unavailable();
					}
					// Pi 1.12 commands cannot run through tool_call policy hooks. Do not
					// enable an alternate live execution path by default or from project JSON.
					if (params.action !== "list" && !(params.action === "describe" && catalog) && process.env.MCP_LAZY_MENU_LIVE !== "1") {
						return unavailable("Read-only menu. Live menu actions bypass model tool hooks. To allow them, start Pi with MCP_LAZY_MENU_LIVE=1.");
					}
					return executeMcpTool(pool, loaded, params, { caller: "operator", signal, catalog });
				},
			}, !!raw.trim());
		},
	});
	if (child()) return;

	pi.registerTool({
		name: "mcp", label: "MCP", description: TOOL_DESCRIPTION, parameters,
		async execute(_id, params, signal, _update, ctx) {
			const session = active;
			if (!session || child() || session.pool.cwd !== ctx.cwd || !pi.getActiveTools().includes("mcp") ||
				(!ctx.isProjectTrusted() && (session.trusted || params.action !== "list"))) return unavailable();
			return executeMcpTool(session.pool, session.loaded, params, { signal });
		},
		renderCall(args, theme) {
			const label = [args.action, args.server, args.tool].filter((part) => typeof part === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(part)).join(" ");
			return new Text(theme.fg("toolTitle", `MCP ${label}`), 0, 0);
		},
		renderResult(result, { expanded }, theme, ctx) {
			// Only render the supplied record. Old results need no live catalog or temp-file reads.
			const summary = recordedSummary(result.details, ctx.isError, ctx.durationMs);
			const text = result.content.map((item) => item.type === "text" ? sanitizeText(item.text) : "[image]").join("\n");
			const lines = text.split("\n");
			const preview = expanded ? text : lines.slice(0, 3).map((line) => truncateChars(line, 140)).join("\n");
			const more = preview !== text ? `\n${ctx.keyHint("app.tools.expand", "expand")}` : "";
			return new Text(theme.fg(ctx.isError ? "error" : "muted", summary) + `\n${preview}${more}`, 0, 0);
		},
	});
	pi.on("session_start", async (_event, ctx) => {
		await close();
		if (!child()) bind(ctx, load(ctx), ctx.isProjectTrusted());
	});
	pi.on("session_tree", async (_event, ctx) => {
		const previous = active;
		await close();
		if (previous && previous.pool.cwd === ctx.cwd && !child()) bind(ctx, previous.loaded, previous.trusted);
	});
	pi.on("session_shutdown", close);
}
