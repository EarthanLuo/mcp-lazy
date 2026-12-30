import { closeSync, constants, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import type { HttpServerConfig, LoadedConfig, ServerConfig, ServerDefinition, StdioServerConfig } from "./types.ts";

export interface LoadLazyMcpConfigOptions {
	agentDir: string;
	cwd: string;
	projectTrusted: boolean;
	/** Project config directory name, defaults to ".pi". */
	configDirName?: string;
}

type JsonRecord = Record<string, unknown>;
type ConfigSource = "<agent>/mcp.json" | ".mcp.json" | ".pi/mcp.json";

interface ConfigFile {
	path: string;
	source: ConfigSource;
}

interface ParsedFile {
	mcpServers: JsonRecord;
	servers: unknown;
	includeDotMcp?: boolean;
}

const MAX_CONFIG_BYTES = 1024 * 1024;
const SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,128}$/;
const ENV_TEMPLATE_RE = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/;
const OVERRIDE_FIELDS = ["enabled", "timeout", "description"];
const BASE_FIELDS = [...OVERRIDE_FIELDS, "type", "protocol"];
const STDIO_FIELDS = ["command", "args", "env", "cwd"];
const HTTP_FIELDS = ["url", "headers"];

function isRecord(value: unknown): value is JsonRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isServerName(value: unknown): value is string {
	return typeof value === "string" && SERVER_NAME_RE.test(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
	return isRecord(value) && Object.values(value).every((entry) => typeof entry === "string");
}

function stripBom(text: string): string {
	return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function isOverrideEntry(raw: JsonRecord): boolean {
	return raw.command === undefined && raw.url === undefined && raw.type === undefined;
}

function validateBaseFields(raw: JsonRecord): string | undefined {
	if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") return "enabled must be a boolean";
	if (raw.description !== undefined && typeof raw.description !== "string") return "description must be a string";
	if (raw.protocol !== undefined && raw.protocol !== "auto" && raw.protocol !== "2026-07-28") {
		return "protocol must be auto or 2026-07-28";
	}
	if (raw.timeout !== undefined && (typeof raw.timeout !== "number" || !Number.isFinite(raw.timeout) || raw.timeout < 0.001 || raw.timeout > 3600)) {
		return "timeout must be between 0.001 and 3600 seconds";
	}
	return undefined;
}

function applyBaseFields(config: ServerConfig, raw: JsonRecord): void {
	if (typeof raw.description === "string") config.description = raw.description;
	if (typeof raw.protocol === "string") config.protocol = raw.protocol;
	if (typeof raw.timeout === "number") config.timeout = raw.timeout;
	if (typeof raw.enabled === "boolean") config.enabled = raw.enabled;
}

function unsupportedPermissionField(raw: JsonRecord): string | undefined {
	if (Object.hasOwn(raw, "exposure")) return "exposure is not supported";
	if (["auth", "oauth", "toolExposure"].some((key) => Object.hasOwn(raw, key))) {
		return "auth, oauth and toolExposure are not supported";
	}
	return undefined;
}

function validateFull(raw: JsonRecord, scope: ServerDefinition["scope"]): ServerConfig | string {
	const baseError = unsupportedPermissionField(raw) ?? validateBaseFields(raw);
	if (baseError) return baseError;

	const { type, url, command, headers, env, args, cwd } = raw;
	if (type === "sse") return "legacy SSE transport is not supported; use streamable HTTP";
	if (Object.hasOwn(raw, "transport") || (type !== undefined && type !== "http" && type !== "streamable-http" && type !== "stdio")) {
		return "unsupported transport; use stdio or streamable HTTP";
	}
	const hasStdio = STDIO_FIELDS.some((key) => Object.hasOwn(raw, key));
	const hasHttp = HTTP_FIELDS.some((key) => Object.hasOwn(raw, key));
	if ((hasStdio && hasHttp) || (hasStdio && (type === "http" || type === "streamable-http")) || (hasHttp && type === "stdio")) {
		return "stdio and HTTP fields cannot be combined";
	}
	if (Object.keys(raw).some((key) => !BASE_FIELDS.includes(key) && !STDIO_FIELDS.includes(key) && !HTTP_FIELDS.includes(key))) {
		return "unsupported server field";
	}

	if (hasHttp || type === "http" || type === "streamable-http") {
		const endpoint = typeof url === "string" ? URL.parse(url) : null;
		if (!endpoint || typeof url !== "string" || (endpoint.protocol !== "http:" && endpoint.protocol !== "https:")) {
			return "url must be an HTTP or HTTPS URL";
		}
		if (endpoint.username || endpoint.password) return "url must not contain credentials";
		const host = endpoint.hostname;
		const loopback = host === "localhost" || host === "localhost." || host === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(host);
		if (endpoint.protocol !== "https:" && !loopback) return "url must use HTTPS unless the host is loopback";
		const config: HttpServerConfig = { url };
		if (headers !== undefined) {
			if (!isStringRecord(headers)) return "headers must map names to strings";
			const values = Object.values(headers);
			if (values.some((value) => value.startsWith("!"))) return "shell expansion is not allowed in headers";
			if (scope === "project" && values.some((value) => ENV_TEMPLATE_RE.test(value))) {
				return "environment variable expansion in headers is only allowed in global definitions";
			}
			config.headers = { ...headers };
		}
		applyBaseFields(config, raw);
		return config;
	}

	if (typeof command !== "string" || command.trim() === "") return "command must be a non-empty string";
	const config: StdioServerConfig = { command };
	if (args !== undefined) {
		if (!(Array.isArray(args) && args.every((arg): arg is string => typeof arg === "string"))) {
			return "args must be an array of strings";
		}
		config.args = [...args];
	}
	if (env !== undefined) {
		if (!isStringRecord(env)) return "env must map names to strings";
		if (Object.values(env).some((value) => value.startsWith("!"))) return "shell expansion is not allowed in env";
		if (scope === "project" && Object.values(env).some((value) => ENV_TEMPLATE_RE.test(value))) {
			return "environment variable expansion in env is only allowed in global definitions";
		}
		config.env = { ...env };
	}
	if (cwd !== undefined) {
		if (typeof cwd !== "string") return "cwd must be a string";
		config.cwd = cwd;
	}
	applyBaseFields(config, raw);
	return config;
}

function validateDefinition(
	name: string,
	raw: unknown,
	source: ConfigSource,
	scope: ServerDefinition["scope"],
	errors: string[],
): ServerDefinition | undefined {
	const config = isRecord(raw) ? validateFull(raw, scope) : "definition must be an object";
	if (typeof config === "string") {
		errors.push(`${source}: server "${name}": ${config}`);
		return undefined;
	}
	return { name, config, source, scope };
}

function readConfigFile({ path, source }: ConfigFile, errors: string[]): ParsedFile | undefined {
	const invalid = (message: string): undefined => {
		errors.push(`${source}: ${message}`);
		return undefined;
	};
	let fd: number;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { mcpServers: {}, servers: undefined };
		return invalid("could not read config file");
	}

	let text: string;
	try {
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile()) return invalid("expected a regular config file");
			if (stat.size > MAX_CONFIG_BYTES) return invalid("config file exceeds 1 MiB");
			// Bound the read itself too, in case the file grows after fstat.
			const buffer = Buffer.allocUnsafe(MAX_CONFIG_BYTES + 1);
			let length = 0;
			while (length < buffer.length) {
				const count = readSync(fd, buffer, length, buffer.length - length, null);
				if (count === 0) break;
				length += count;
			}
			if (length > MAX_CONFIG_BYTES) return invalid("config file exceeds 1 MiB");
			text = stripBom(buffer.toString("utf8", 0, length));
		} finally {
			closeSync(fd);
		}
	} catch {
		return invalid("could not read config file");
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return invalid("invalid JSON");
	}
	if (!isRecord(parsed)) return invalid("expected a JSON object");
	if (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers)) return invalid('"mcpServers" must be an object');
	if (source !== "<agent>/mcp.json" && parsed.servers !== undefined && !Array.isArray(parsed.servers)) {
		return invalid('"servers" must be an array of server names');
	}
	if (source === ".pi/mcp.json" && parsed.includeDotMcp !== undefined && typeof parsed.includeDotMcp !== "boolean") {
		return invalid('"includeDotMcp" must be a boolean');
	}
	return { mcpServers: parsed.mcpServers ?? {}, servers: parsed.servers, includeDotMcp: parsed.includeDotMcp === true };
}

export function loadLazyMcpConfig(options: LoadLazyMcpConfigOptions): LoadedConfig {
	const errors: string[] = [];
	const notes: string[] = [];
	const projectFiles: ConfigFile[] = [
		{ path: join(options.cwd, ".mcp.json"), source: ".mcp.json" },
		// Use the category label even when the host supplies a different directory name.
		{ path: join(options.cwd, options.configDirName ?? ".pi", "mcp.json"), source: ".pi/mcp.json" },
	];
	if (options.projectTrusted !== true) {
		const sources = projectFiles.filter(({ path }) => existsSync(path)).map(({ source }) => source);
		if (sources.length > 0) notes.push(`Project MCP config was ignored because the project is not trusted: ${sources.join(", ")}`);
		return { servers: [], errors, notes };
	}

	// A bare .mcp.json does not trigger Pi's trust flow. Never infer approval from
	// incidental files or a trust store: require an opt-in in Pi's protected config.
	const [legacy, primary] = projectFiles as [ConfigFile, ConfigFile];
	const config = readConfigFile(primary, errors);
	if (!config) return { servers: [], errors, notes };
	const sources = [{ file: primary, parsed: config }];
	if (config.includeDotMcp) {
		const parsed = readConfigFile(legacy, errors);
		if (!parsed) return { servers: [], errors, notes };
		sources.unshift({ file: legacy, parsed });
	} else if (existsSync(legacy.path)) {
		notes.push("Ignored .mcp.json. To include it, set includeDotMcp: true in trusted .pi/mcp.json.");
	}

	// Merge project mcpServers by name before validating. Top-level servers arrays are unioned in order.
	const projectEntries = new Map<string, { raw: unknown; source: ConfigSource }>();
	const selectedNames = new Map<string, ConfigSource>();
	for (const { file, parsed } of sources) {
		for (const [name, raw] of Object.entries(parsed.mcpServers)) {
			if (!isServerName(name)) {
				errors.push(`${file.source}: invalid server name (use 1-128 ASCII letters, digits, underscores or hyphens)`);
				continue;
			}
			projectEntries.set(name, { raw, source: file.source });
		}
		if (!Array.isArray(parsed.servers)) continue;
		for (const name of parsed.servers) {
			if (!isServerName(name)) errors.push(`${file.source}: "servers" contains an invalid server name`);
			else if (!selectedNames.has(name)) selectedNames.set(name, file.source);
		}
	}

	// Read the global file on first reference, and validate only the entries the project actually uses.
	const globalFile: ConfigFile = { path: join(options.agentDir, "mcp.json"), source: "<agent>/mcp.json" };
	let globalServers: JsonRecord | null | undefined;
	function resolveGlobal(name: string, source: ConfigSource, notFound: string): ServerDefinition | undefined {
		if (globalServers === undefined) globalServers = readConfigFile(globalFile, errors)?.mcpServers ?? null;
		if (globalServers === null) return undefined;
		if (!Object.hasOwn(globalServers, name)) {
			errors.push(`${source}: server "${name}" ${notFound}`);
			return undefined;
		}
		return validateDefinition(name, globalServers[name], globalFile.source, "global", errors);
	}

	const servers: ServerDefinition[] = [];
	for (const [name, { raw, source }] of projectEntries) {
		if (isRecord(raw) && isOverrideEntry(raw)) {
			const overrideError = unsupportedPermissionField(raw) ?? (
				Object.keys(raw).some((key) => !OVERRIDE_FIELDS.includes(key))
					? "only enabled, timeout and description can be overridden"
					: validateBaseFields(raw)
			);
			if (overrideError) {
				errors.push(`${source}: server "${name}": ${overrideError}`);
				continue;
			}
			const base = resolveGlobal(name, source, "needs a command or url, or a global server to override");
			if (!base) continue;
			if (base.config.enabled === false) {
				if (raw.enabled === true) errors.push(`${source}: server "${name}" cannot enable a disabled global server`);
				continue;
			}
			const config = { ...base.config };
			applyBaseFields(config, raw);
			if (config.enabled !== false) servers.push({ name, config, source, scope: "project" });
			continue;
		}
		const definition = validateDefinition(name, raw, source, "project", errors);
		if (definition && definition.config.enabled !== false) servers.push(definition);
	}

	for (const [name, source] of selectedNames) {
		// Even an invalid or disabled project entry shadows a same-named global entry.
		if (projectEntries.has(name)) continue;
		const definition = resolveGlobal(name, source, "selected by the project does not exist");
		if (definition && definition.config.enabled !== false) servers.push(definition);
	}

	return { servers, errors, notes };
}
