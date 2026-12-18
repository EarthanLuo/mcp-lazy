import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { PiMcpModule } from "./types.ts";

const MODULE_RELATIVE_PATH = join("node_modules", "@earendil-works", "pi-mcp", "dist", "index.js");

let cached: Promise<PiMcpModule> | undefined;

/** Load @earendil-works/pi-mcp from pi's install, caching the module promise. */
export function loadPiMcp(): Promise<PiMcpModule> {
	cached ??= importPiMcp();
	return cached;
}

async function importPiMcp(): Promise<PiMcpModule> {
	const found = findPiMcpModule();
	if (!found) {
		throw new Error(
			`Could not find @earendil-works/pi-mcp (${MODULE_RELATIVE_PATH}) in pi's install; cannot start MCP servers.`,
		);
	}
	const module = (await import(pathToFileURL(found).href)) as PiMcpModule;
	if (!module.McpClient || !module.StdioTransport || !module.StreamableHttpTransport) {
		throw new Error(`Loaded ${found}, but it does not export McpClient, StdioTransport and StreamableHttpTransport.`);
	}
	return module;
}

function findPiMcpModule(): string | undefined {
	return moduleFromArgv() ?? moduleFromManagedInstall();
}

/** Walk up from the running pi entry script, which lives inside the install's node_modules tree. */
function moduleFromArgv(): string | undefined {
	const entry = process.argv[1];
	if (!entry) return undefined;
	let dir = dirname(entry);
	for (;;) {
		const candidate = join(dir, MODULE_RELATIVE_PATH);
		if (existsSync(candidate)) return candidate;
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

/** Managed installs keep every release under ~/.pi/agent/install/releases/<version>/. */
function moduleFromManagedInstall(): string | undefined {
	const installDir = join(homedir(), ".pi", "agent", "install");
	const releasesDir = join(installDir, "releases");
	const versions: string[] = [];
	const versionFile = join(installDir, "current-version");
	if (existsSync(versionFile)) {
		const current = readFileSync(versionFile, "utf8").trim();
		if (current) versions.push(current);
	}
	if (existsSync(releasesDir)) {
		let entries: string[] = [];
		try {
			entries = readdirSync(releasesDir).sort().reverse();
		} catch {
			entries = [];
		}
		for (const entry of entries) {
			if (!versions.includes(entry)) versions.push(entry);
		}
	}
	for (const version of versions) {
		const candidate = join(releasesDir, version, MODULE_RELATIVE_PATH);
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
}
