import { MAX_MODEL_TEXT_BYTES, truncateChars } from "./output.ts";
import type { LoadedConfig, McpTool, ServerStatus } from "./types.ts";

const MAX_DESCRIPTION_CHARS = 120;
const MAX_SIGNATURE_CHARS = 120;
const MAX_SIGNATURE_PARAMS = 6;
const MAX_SCHEMA_DEPTH = 2;
const MAX_TYPE_LABEL_CHARS = 32;
const MAX_LITERAL_CHARS = 24;
const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function shorten(text: string, maxChars: number): string {
	return truncateChars(text, maxChars);
}

function shortLiteral(value: unknown): string {
	let text: string;
	try {
		text = JSON.stringify(value) ?? String(value);
	} catch {
		text = String(value);
	}
	return shorten(text, MAX_LITERAL_CHARS);
}

function schemaTypeLabel(schema: unknown, depth = 0): string {
	if (!isRecord(schema) || depth >= MAX_SCHEMA_DEPTH) return "any";
	if ("const" in schema) return shortLiteral(schema.const);
	if (Array.isArray(schema.enum) && schema.enum.length > 0) {
		const shown = schema.enum.slice(0, 4).map(shortLiteral);
		const suffix = schema.enum.length > shown.length ? "|…" : "";
		return shorten(`${shown.join("|")}${suffix}`, MAX_TYPE_LABEL_CHARS);
	}
	for (const key of ["anyOf", "oneOf"] as const) {
		const variants = schema[key];
		if (Array.isArray(variants) && variants.length > 0) {
			const labels: string[] = [];
			for (const variant of variants.slice(0, 3)) {
				const label = schemaTypeLabel(variant, depth + 1);
				if (!labels.includes(label)) labels.push(label);
			}
			const suffix = variants.length > labels.length ? "|…" : "";
			return shorten(`${labels.join("|")}${suffix}`, MAX_TYPE_LABEL_CHARS);
		}
	}
	const type = schema.type;
	if (Array.isArray(type)) {
		const names = [...new Set(type.filter((entry): entry is string => typeof entry === "string"))];
		return shorten(names.length > 0 ? names.join("|") : "any", MAX_TYPE_LABEL_CHARS);
	}
	if (typeof type === "string") {
		if (type === "array") {
			if (isRecord(schema.items)) return shorten(`${schemaTypeLabel(schema.items, depth + 1)}[]`, MAX_TYPE_LABEL_CHARS);
			return "array";
		}
		return shorten(type, MAX_TYPE_LABEL_CHARS);
	}
	if (isRecord(schema.properties)) return "object";
	if (schema.items !== undefined) return "array";
	return "any";
}

/** Compact parameter signature such as `(text: string, limit?: number)` derived from a JSON Schema. */
export function formatCompactSignature(schema: unknown, maxChars = MAX_SIGNATURE_CHARS): string {
	if (!isRecord(schema) || !isRecord(schema.properties)) return "()";
	const properties = schema.properties;
	const entries = Object.entries(properties);
	if (entries.length === 0) return "()";
	const required = new Set(
		Array.isArray(schema.required) ? schema.required.filter((name): name is string => typeof name === "string") : [],
	);
	const shown = entries.slice(0, MAX_SIGNATURE_PARAMS);
	const parts = shown.map(([name, propertySchema]) => {
		const displayName = IDENTIFIER_RE.test(name) ? name : JSON.stringify(name);
		const optional = required.has(name) ? "" : "?";
		return `${displayName}${optional}: ${schemaTypeLabel(propertySchema)}`;
	});
	if (entries.length > shown.length) parts.push(`… +${entries.length - shown.length} more`);
	return shorten(`(${parts.join(", ")})`, maxChars);
}

export function formatToolSignature(tool: Pick<McpTool, "name" | "inputSchema">): string {
	return `${tool.name}${formatCompactSignature(tool.inputSchema)}`;
}

export function firstLine(text: string | undefined, maxChars = MAX_DESCRIPTION_CHARS): string {
	if (!text) return "";
	const line = text.split(/\r?\n/).find((entry) => entry.trim().length > 0)?.trim() ?? "";
	return truncateChars(line, maxChars);
}

function prettyJson(value: unknown): string {
	try {
		return JSON.stringify(value, null, 2) ?? String(value);
	} catch {
		return String(value);
	}
}

export function findMcpTool(tools: readonly McpTool[], toolName: string): McpTool | undefined {
	return tools.find((tool) => tool.name === toolName);
}

export function formatTools(server: string, tools: readonly McpTool[]): string {
	if (tools.length === 0) return `MCP server "${server}" exposes no tools.`;
	const lines = [`MCP server "${server}" exposes ${tools.length} tool${tools.length === 1 ? "" : "s"}:`];
	for (const tool of tools) {
		const description = firstLine(tool.description);
		const head = `- ${formatToolSignature(tool)}`;
		lines.push(description ? `${head}: ${description}` : head);
	}
	return lines.join("\n");
}

export function formatToolDescription(server: string, tool: McpTool): string {
	const lines = [
		`MCP tool "${tool.name}" on server "${server}":`,
		`signature: ${formatToolSignature(tool)}`,
	];
	if (tool.description?.trim()) {
		lines.push("description:", tool.description.trim());
	}
	if (tool.annotations !== undefined) {
		lines.push("annotations:", prettyJson(tool.annotations));
	}
	lines.push("inputSchema:");
	lines.push(tool.inputSchema === undefined ? "(none provided)" : prettyJson(tool.inputSchema));
	return lines.join("\n");
}

export function formatStatus(statuses: readonly ServerStatus[] | undefined, loaded: LoadedConfig | undefined): string {
	if (!statuses || !loaded) return "MCP config is not loaded for this session yet.";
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

export function buildToolDescription(loaded: LoadedConfig): string {
	const lines = [
		"Lazy MCP gateway. Servers start on first use and stay connected until stopped or the session ends.",
		"Actions: list (server status, starts nothing), tools (list one server's tools with compact parameter signatures), describe (show one tool's full inputSchema; starts the server on demand without calling the tool), call (call one tool), stop (close a server).",
		`Large text results are limited to ${MAX_MODEL_TEXT_BYTES / 1024}KB with head and tail kept; the full text is saved to a temp file when truncated. Images are passed through unchanged.`,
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
