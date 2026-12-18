import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { HttpServerConfig, LoadedConfig, ServerConfig, ServerDefinition, StdioServerConfig } from "./types.ts";

export interface LoadLazyMcpConfigOptions {
	agentDir: string;
	cwd: string;
	projectTrusted: boolean;
	/** Project config directory name, defaults to ".pi". */
	configDirName?: string;
}

interface ParsedFile {
	mcpServers: Record<string, unknown>;
	servers: string[];
}

interface ProjectEntry {
	raw: unknown;
	source: string;
}

const SERVER_NAME_RE = /^[A-Za-z0-9_-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
	return isRecord(value) && Object.values(value).every((entry) => typeof entry === "string");
}

function stripBom(text: string): string {
	return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function isOverrideEntry(raw: Record<string, unknown>): boolean {
	return raw.command === undefined && raw.url === undefined && raw.type === undefined;
}

function validateBaseFields(raw: Record<string, unknown>): string | undefined {
	if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") return "enabled must be a boolean";
	if (raw.description !== undefined && typeof raw.description !== "string") return "description must be a string";
	if (raw.protocol !== undefined && typeof raw.protocol !== "string") return "protocol must be a string";
	if (raw.timeout !== undefined && (typeof raw.timeout !== "number" || !Number.isFinite(raw.timeout) || raw.timeout <= 0)) {
		return "timeout must be a positive number of seconds";
	}
	return undefined;
}

function applyBaseFields(config: StdioServerConfig | HttpServerConfig, raw: Record<string, unknown>): void {
	if (typeof raw.description === "string") config.description = raw.description;
	if (typeof raw.protocol === "string") config.protocol = raw.protocol;
	if (typeof raw.timeout === "number") config.timeout = raw.timeout;
	if (typeof raw.enabled === "boolean") config.enabled = raw.enabled;
}

type ValidationResult = { kind: "defined"; config: ServerConfig } | { kind: "invalid"; error: string };

function validateFull(name: string, raw: Record<string, unknown>): ValidationResult {
	const invalid = (message: string): ValidationResult => ({ kind: "invalid", error: message });
	if (!SERVER_NAME_RE.test(name)) return invalid(`invalid server name "${name}" (use letters, digits, "_" and "-")`);
	const baseError = validateBaseFields(raw);
	if (baseError) return invalid(`server "${name}": ${baseError}`);

	const { type, url, command } = raw;
	if (type === "sse") return invalid(`server "${name}": legacy SSE transport is not supported; use the streamable HTTP URL`);

	if (url !== undefined && (type === undefined || type === "http" || type === "streamable-http")) {
		if (typeof url !== "string" || !URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) {
			return invalid(`server "${name}": url must be an http or https URL`);
		}
		if (raw.headers !== undefined && !isStringRecord(raw.headers)) {
			return invalid(`server "${name}": headers must map names to strings`);
		}
		const config: HttpServerConfig = { url };
		if (isStringRecord(raw.headers)) config.headers = { ...raw.headers };
		applyBaseFields(config, raw);
		return { kind: "defined", config };
	}

	if (command !== undefined && (type === undefined || type === "stdio")) {
		if (typeof command !== "string" || command.trim() === "") {
			return invalid(`server "${name}": command must be a non-empty string`);
		}
		if (raw.args !== undefined && !(Array.isArray(raw.args) && raw.args.every((arg) => typeof arg === "string"))) {
			return invalid(`server "${name}": args must be an array of strings`);
		}
		if (raw.env !== undefined && !isStringRecord(raw.env)) {
			return invalid(`server "${name}": env must map names to strings`);
		}
		if (raw.cwd !== undefined && typeof raw.cwd !== "string") {
			return invalid(`server "${name}": cwd must be a string`);
		}
		const config: StdioServerConfig = { command };
		if (Array.isArray(raw.args)) config.args = [...(raw.args as string[])];
		if (isStringRecord(raw.env)) config.env = { ...raw.env };
		if (typeof raw.cwd === "string") config.cwd = raw.cwd;
		applyBaseFields(config, raw);
		return { kind: "defined", config };
	}

	return invalid(`server "${name}" needs either "command" (stdio) or "url" (streamable HTTP)`);
}

function readConfigFile(path: string, errors: string[]): ParsedFile | undefined {
	if (!existsSync(path)) return undefined;
	let text: string;
	try {
		text = stripBom(readFileSync(path, "utf8"));
	} catch (error) {
		errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
		return undefined;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
		return undefined;
	}
	if (!isRecord(parsed)) {
		errors.push(`${path}: expected a JSON object`);
		return undefined;
	}
	if (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers)) {
		errors.push(`${path}: "mcpServers" must be an object`);
		return undefined;
	}
	const result: ParsedFile = { mcpServers: parsed.mcpServers ?? {}, servers: [] };
	if (parsed.servers !== undefined) {
		if (Array.isArray(parsed.servers) && parsed.servers.every((name) => typeof name === "string")) {
			result.servers = parsed.servers as string[];
		} else {
			errors.push(`${path}: "servers" must be an array of server names`);
		}
	}
	return result;
}

export function loadLazyMcpConfig(options: LoadLazyMcpConfigOptions): LoadedConfig {
	const configDirName = options.configDirName ?? ".pi";
	const errors: string[] = [];
	const notes: string[] = [];

	// Global file only defines servers; nothing becomes available without a trusted project selection.
	const globalPath = join(options.agentDir, "mcp.json");
	const globalServers = new Map<string, ServerDefinition>();
	const globalFile = readConfigFile(globalPath, errors);
	if (globalFile) {
		for (const [name, raw] of Object.entries(globalFile.mcpServers)) {
			if (!isRecord(raw)) {
				errors.push(`${globalPath}: server "${name}" must be an object`);
				continue;
			}
			if (isOverrideEntry(raw)) {
				errors.push(`${globalPath}: server "${name}" needs "command" or "url"`);
				continue;
			}
			const validated = validateFull(name, raw);
			if (validated.kind === "invalid") {
				errors.push(`${globalPath}: ${validated.error}`);
				continue;
			}
			globalServers.set(name, { name, config: validated.config, source: globalPath, scope: "global" });
		}
	}

	const projectPaths = [join(options.cwd, ".mcp.json"), join(options.cwd, configDirName, "mcp.json")];
	const existingProjectPaths = projectPaths.filter((path) => existsSync(path));

	if (options.projectTrusted !== true) {
		if (existingProjectPaths.length > 0) {
			notes.push(
				`Project MCP config was ignored because the project is not trusted: ${existingProjectPaths.join(", ")}`,
			);
		}
		return { servers: [], errors, notes };
	}

	// Merge project mcpServers by name; a later file wins. Top-level servers arrays are unioned in order.
	const projectEntries = new Map<string, ProjectEntry>();
	const selectedNames = new Map<string, string>();
	for (const path of projectPaths) {
		const file = readConfigFile(path, errors);
		if (!file) continue;
		for (const [name, raw] of Object.entries(file.mcpServers)) {
			if (!SERVER_NAME_RE.test(name)) {
				errors.push(`${path}: invalid server name "${name}" (use letters, digits, "_" and "-")`);
				continue;
			}
			projectEntries.set(name, { raw, source: path });
		}
		for (const name of file.servers) {
			if (!selectedNames.has(name)) selectedNames.set(name, path);
		}
	}

	const selected = new Map<string, ServerDefinition>();
	for (const [name, entry] of projectEntries) {
		if (!isRecord(entry.raw)) {
			errors.push(`${entry.source}: server "${name}" must be an object`);
			continue;
		}
		if (isOverrideEntry(entry.raw)) {
			const base = globalServers.get(name);
			if (!base) {
				errors.push(`${entry.source}: server "${name}" needs "command" or "url", or a global server to override`);
				continue;
			}
			const merged = { ...base.config, ...entry.raw } as Record<string, unknown>;
			const validated = validateFull(name, merged);
			if (validated.kind === "invalid") {
				errors.push(`${entry.source}: ${validated.error}`);
				continue;
			}
			selected.set(name, { name, config: validated.config, source: entry.source, scope: "project" });
			continue;
		}
		const validated = validateFull(name, entry.raw);
		if (validated.kind === "invalid") {
			errors.push(`${entry.source}: ${validated.error}`);
			continue;
		}
		selected.set(name, { name, config: validated.config, source: entry.source, scope: "project" });
	}

	for (const [name, source] of selectedNames) {
		if (selected.has(name)) continue;
		const global = globalServers.get(name);
		if (!global) {
			errors.push(`${source}: project selects unknown server "${name}"`);
			continue;
		}
		selected.set(name, { ...global });
	}

	const servers = [...selected.values()].filter((definition) => definition.config.enabled !== false);
	return { servers, errors, notes };
}
