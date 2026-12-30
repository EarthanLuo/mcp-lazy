import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { firstLine, formatToolSignature } from "./format.ts";
import { MAX_ARGS_BYTES, validateArgs, type GatewayResult, type McpToolParams } from "./gateway.ts";
import { sanitizeText } from "./output.ts";
import type { McpTool, ServerStatus } from "./types.ts";

export interface MenuSession {
	readOnly: boolean;
	alive(): boolean;
	list(): ServerStatus[];
	cached(server: string): readonly McpTool[] | undefined;
	run(params: McpToolParams, signal: AbortSignal, catalog?: readonly McpTool[]): Promise<GatewayResult>;
}

type Row = { label: string; hint?: string };
type Ui = ExtensionCommandContext["ui"];

/** One keyboard viewport for menus and scrollable read-only pages. Selection uses indices, not display text. */
async function page(ui: Ui, title: string, rows: Row[], body = "", initial = 0): Promise<number | undefined> {
	const confirmation = title.startsWith("Confirm");
	return ui.custom<number | undefined>((tui, theme, keys, done) => {
		let cursor = initial, step = 1, last = 0;
		let reviewed = 0, reviewStep = 0, reviewWidth = 0;
		const reading = !rows.length;
		return {
			capturesViewportInput: true,
			invalidate() {},
			handleInput(data) {
				if (keys.matches(data, "tui.select.cancel")) return done(undefined);
				if (reviewStep) {
					if (keys.matches(data, "tui.select.confirm")) { reviewed += reviewStep; tui.requestRender(); }
					return;
				}
				if (keys.matches(data, "tui.select.confirm")) return done(reading ? undefined : cursor);
				if (keys.matches(data, "tui.select.up")) cursor--;
				else if (keys.matches(data, "tui.select.down")) cursor++;
				else if (keys.matches(data, "tui.select.pageUp")) cursor -= step;
				else if (keys.matches(data, "tui.select.pageDown")) cursor += step;
				cursor = Math.min(last, Math.max(0, cursor));
				tui.requestRender();
			},
			render(width) {
				const inner = Math.max(1, width - 2);
				const height = Math.max(4, tui.terminal.rows - 7);
				const lines = [theme.fg("accent", theme.bold(` ${title}`))];
				const text = body ? wrapTextWithAnsi(sanitizeText(body), inner) : [];
				if (confirmation) {
					// Never offer a live action with part of the target or warning cropped away.
					if (reviewWidth !== width) { reviewed = 0; cursor = 0; reviewWidth = width; }
					reviewStep = 0;
					if (text.length - reviewed > height - 4) {
						cursor = 0;
						reviewStep = Math.min(height - 2, text.length - reviewed);
						for (const line of text.slice(reviewed, reviewed + reviewStep)) lines.push(` ${line}`);
						lines.push(theme.fg("dim", " Enter next · Esc cancel"));
						return lines.map((line) => truncateToWidth(line, width));
					}
				}
				if (!reading) {
					for (const line of text.slice(reviewed, reviewed + Math.max(1, height - 4))) lines.push(theme.fg("muted", ` ${line}`));
				}
				const length = reading ? text.length : rows.length;
				step = Math.max(1, Math.min(reading ? height : 12, height - lines.length - 1));
				last = Math.max(0, reading ? length - step : length - 1);
				cursor = Math.min(cursor, last);
				const start = reading ? cursor : Math.max(0, Math.min(length - step, cursor - Math.floor(step / 2)));
				const end = Math.min(length, start + step);
				for (let index = start; index < end; index++) {
					if (reading) { lines.push(` ${text[index]}`); continue; }
					const { label, hint } = rows[index]!;
					const current = cursor === index;
					const left = theme.fg(current ? "accent" : "text", `${current ? "›" : " "} ${sanitizeText(label).replaceAll("\n", " ")}`);
					lines.push(left + (hint ? theme.fg("dim", `   ${firstLine(hint)}`) : ""));
				}
				const range = length > step ? `${start + 1}–${end}/${length}  ` : "";
				lines.push(theme.fg("dim", ` ${range}${reading ? "↑↓ scroll" : "↑↓ move  Enter select"}  Esc back`));
				return lines.map((line) => truncateToWidth(line, width));
			},
		};
	}, { blocked: { kind: confirmation ? "permission" : "question", message: title } });
}

function stateText(status: ServerStatus): string {
	if (status.discovering) return "discovering";
	if (status.activeCalls) return `${status.activeCalls} active`;
	return status.toolCount === undefined ? status.state : `${status.state} · ${status.toolCount} cached`;
}

export async function showMenu(ui: Ui, session: MenuSession, ignored: boolean): Promise<void> {
	async function run(params: McpToolParams, catalog?: readonly McpTool[]) {
		if (!session.alive()) return false;
		const result = await ui.custom<GatewayResult | undefined>((tui, theme, keys, done) => {
			const job = new AbortController();
			let disposed = false;
			const finish = (value?: GatewayResult) => { if (!disposed) done(value); };
			void session.run(params, job.signal, catalog).then(finish, () => finish());
			return {
				invalidate() {},
				dispose() { disposed = true; job.abort(); },
				render(width) {
					const hint = params.action === "stop" ? "Closing…" : job.signal.aborted ? "Cancelling…" : "Esc cancel";
					return [truncateToWidth(theme.fg("accent", ` MCP · ${params.action} ${params.server ?? ""}   ${hint}`), width)];
				},
				handleInput(data) {
					if (params.action !== "stop" && keys.matches(data, "tui.select.cancel")) { job.abort(); tui.requestRender(); }
				},
			};
		});
		if (!session.alive()) return false;
		if (!result) {
			await page(ui, "MCP · unknown", [], "Result unavailable. Do not retry automatically.");
			return false;
		}
		const title = params.action === "call" ? "Call result" : params.action === "describe" ? "Tool schema" : "MCP status";
		if (result.isError || ["call", "describe", "list"].includes(params.action)) {
			const body = result.content.map((item) => item.type === "text" ? item.text : "[image]").join("\n");
			await page(ui, `${title} · ${result.details.outcome}`, [], body);
		}
		return !result.isError;
	}

	async function confirm(action: "call" | "stop", target: string): Promise<boolean> {
		const consequence = action === "call" ? "Send arguments once. May change data or incur costs." : "Disconnect and interrupt any calls.";
		return await page(ui, `Confirm ${action}`, [{ label: "Cancel" }, { label: action === "call" ? "Send call" : "Stop server" }],
			`${target}\n${consequence}`) === 1;
	}

	async function toolMenu(server: string, tool: string, catalog: readonly McpTool[]) {
		while (session.alive() && session.cached(server) === catalog) {
			const actions = [{ label: "View schema", hint: "cached" }];
			if (!session.readOnly) actions.push({ label: "Call tool", hint: "confirm before sending" });
			const choice = await page(ui, `${server} / ${tool}`, actions);
			if (choice === undefined || !session.alive()) return;
			if (choice === 0) { await run({ action: "describe", server, tool }, catalog); continue; }
			const value = await ui.input("JSON arguments", "{} (empty for no arguments)");
			if (value === undefined || !session.alive()) continue;
			let args: Record<string, unknown>;
			try {
				if (Buffer.byteLength(value) > MAX_ARGS_BYTES) throw Error();
				args = validateArgs(JSON.parse(value.trim() || "{}"));
			} catch {
				await page(ui, "Invalid arguments", [], "Enter one JSON object up to 256 KiB. Nothing sent.");
				continue;
			}
			if (await confirm("call", `${server} / ${tool}`)) await run({ action: "call", server, tool, args }, catalog);
		}
	}

	async function browse(server: string) {
		const catalog = session.cached(server);
		if (!catalog) return;
		if (!catalog.length) { await page(ui, "MCP tools", [], "No tools exposed."); return; }
		const rows = catalog.map((item) => ({ label: formatToolSignature(item), hint: firstLine(item.description) }));
		let selected = 0;
		while (session.alive() && session.cached(server) === catalog) {
			const index = await page(ui, `MCP tools · ${server} · ${rows.length} cached`, rows, "", selected);
			if (index === undefined) return;
			selected = index;
			await toolMenu(server, catalog[index]!.name, catalog);
		}
	}

	async function manage(server: string) {
		while (session.alive()) {
			const status = session.list().find((item) => item.name === server);
			if (!status) return;
			const actions = [];
			if (status.state === "stopped" || status.state === "failed") actions.push({ label: "Connect", hint: "handshake only" });
			if (status.toolCount !== undefined) actions.push({ label: "Browse cached tools" }, { label: "Refresh tools", hint: "request new list" });
			else if (status.state !== "stopping") actions.push({ label: "Discover tools", hint: "connect if needed" });
			if (status.state === "starting" || status.state === "running") actions.push({ label: "Stop server" });
			actions.push({ label: "View status" });
			const index = await page(ui, `${server} · ${stateText(status)}`, actions, status.error ?? status.source);
			if (index === undefined || !session.alive()) return;
			switch (actions[index]!.label) {
				case "Connect": await run({ action: "connect", server }); break;
				case "Discover tools": if (await run({ action: "tools", server })) await browse(server); break;
				case "Refresh tools": if (await run({ action: "refresh", server })) await browse(server); break;
				case "Browse cached tools": await browse(server); break;
				case "Stop server": if (await confirm("stop", server)) await run({ action: "stop", server }); break;
				case "View status": await run({ action: "list" }); break;
			}
		}
	}

	while (session.alive()) {
		const statuses = session.list().sort((a, b) => Number(b.state !== "stopped") - Number(a.state !== "stopped"));
		const rows: Row[] = statuses.map((s) => ({ label: `${s.name} · ${stateText(s)}`, hint: s.description ?? s.scope }));
		rows.push({ label: "View status", hint: "configuration and diagnostics" });
		const note = !statuses.length ? "No servers selected. Check project trust and configuration." : session.readOnly
			? "Read-only menu. Live actions require MCP_LAZY_MENU_LIVE=1."
			: "Browse without connecting. Select a server to manage it.";
		const choice = await page(ui, `MCP servers · ${statuses.length} selected`, rows, (ignored ? "Arguments ignored.\n" : "") + note);
		ignored = false;
		if (choice === undefined || !session.alive()) return;
		if (choice === statuses.length) await run({ action: "list" });
		else await manage(statuses[choice]!.name);
	}
}
