import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { loadLazyMcpConfig } from "../src/config.ts";

function workspace(t: TestContext, legacy = false) {
	const root = mkdtempSync(join(tmpdir(), "mcp-lazy-config-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	if (legacy) writeJson(join(cwd, ".pi", "mcp.json"), { includeDotMcp: true });
	return { root, agentDir, cwd, globalPath: join(agentDir, "mcp.json"), dotMcpPath: join(cwd, ".mcp.json"), piMcpPath: join(cwd, ".pi", "mcp.json") };
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

test("a global-only server is unavailable when the project selects nothing", (t) => {
	const ws = workspace(t);
	writeJson(ws.globalPath, { mcpServers: { globalOnly: { command: "node", args: ["server.js"] } } });

	const loaded = loadLazyMcpConfig({ agentDir: ws.agentDir, cwd: ws.cwd, projectTrusted: true });

	assert.deepEqual(loaded.servers, []);
	assert.deepEqual(loaded.errors, []);
});

test("a project-defined server is available without a servers array and hides global servers", (t) => {
	const ws = workspace(t);
	writeJson(ws.globalPath, { mcpServers: { globalOnly: { command: "node", args: ["global.js"] } } });
	writeJson(ws.piMcpPath, {
		mcpServers: { local: { command: "node", args: ["local.js"], description: "local server" } },
	});

	const loaded = loadLazyMcpConfig({ agentDir: ws.agentDir, cwd: ws.cwd, projectTrusted: true });

	assert.deepEqual(loaded.servers.map((server) => server.name), ["local"]);
	const local = loaded.servers[0]!;
	assert.equal(local.scope, "project");
	assert.equal(local.source, ".pi/mcp.json");
	assert.deepEqual(local.config, { command: "node", args: ["local.js"], description: "local server" });
	assert.deepEqual(loaded.errors, []);
});

test("the project servers array selects only the named global servers", (t) => {
	const ws = workspace(t);
	writeJson(ws.globalPath, {
		mcpServers: {
			alpha: { command: "node", args: ["alpha.js"] },
			beta: { command: "node", args: ["beta.js"] },
		},
	});
	writeJson(ws.piMcpPath, { servers: ["beta"] });

	const loaded = loadLazyMcpConfig({ agentDir: ws.agentDir, cwd: ws.cwd, projectTrusted: true });

	assert.deepEqual(loaded.servers.map((server) => server.name), ["beta"]);
	const beta = loaded.servers[0]!;
	assert.equal(beta.scope, "global");
	assert.equal(beta.source, "<agent>/mcp.json");
	assert.deepEqual(beta.config, { command: "node", args: ["beta.js"] });
	assert.deepEqual(loaded.errors, []);
});

test("an override-only project entry merges the global server and selects it", (t) => {
	const ws = workspace(t, true);
	writeJson(ws.globalPath, {
		mcpServers: {
			shared: { command: "node", args: ["shared.js"], env: { GLOBAL: "1" }, description: "shared global" },
			untouched: { command: "node", args: ["untouched.js"] },
		},
	});
	writeJson(ws.dotMcpPath, {
		mcpServers: {
			shared: { enabled: true, timeout: 30, description: "shared project" },
			ghost: { enabled: true },
		},
	});

	const loaded = loadLazyMcpConfig({ agentDir: ws.agentDir, cwd: ws.cwd, projectTrusted: true });

	assert.deepEqual(loaded.servers.map((server) => server.name), ["shared"]);
	const shared = loaded.servers[0]!;
	assert.equal(shared.scope, "project");
	assert.equal(shared.source, ".mcp.json");
	assert.deepEqual(shared.config, {
		command: "node",
		args: ["shared.js"],
		env: { GLOBAL: "1" },
		description: "shared project",
		timeout: 30,
		enabled: true,
	});
	assert.equal(loaded.errors.length, 1);
	assert.match(loaded.errors[0]!, /ghost/);
	assert.match(loaded.errors[0]!, /override/);
});

test("enabled false entries are dropped after merging", (t) => {
	const ws = workspace(t);
	writeJson(ws.globalPath, {
		mcpServers: {
			disabledGlobal: { command: "node", enabled: false },
			switchedOff: { command: "node" },
		},
	});
	writeJson(ws.piMcpPath, {
		mcpServers: {
			disabledProject: { command: "node", enabled: false },
			switchedOff: { enabled: false },
		},
		servers: ["disabledGlobal"],
	});

	const loaded = loadLazyMcpConfig({ agentDir: ws.agentDir, cwd: ws.cwd, projectTrusted: true });

	assert.deepEqual(loaded.servers, []);
	assert.deepEqual(loaded.errors, []);
});

test("an untrusted project yields zero servers and a note only when a project file exists", (t) => {
	const ws = workspace(t);
	writeFileSync(ws.globalPath, '{"untrustedGlobalMarker":');
	writeJson(ws.dotMcpPath, { servers: ["untrustedSelectionMarker"] });
	mkdirSync(dirname(ws.piMcpPath), { recursive: true });
	writeFileSync(ws.piMcpPath, '{"untrustedProjectMarker":');

	const untrusted = loadLazyMcpConfig({ agentDir: ws.agentDir, cwd: ws.cwd, projectTrusted: false });
	assert.deepEqual(untrusted.servers, []);
	assert.deepEqual(untrusted.notes, ["Project MCP config was ignored because the project is not trusted: .mcp.json, .pi/mcp.json"]);
	assert.deepEqual(untrusted.errors, []);

	const noProjectFile = workspace(t);
	writeJson(noProjectFile.globalPath, { mcpServers: { globalOnly: { command: "node" } } });
	const untrustedEmpty = loadLazyMcpConfig({ agentDir: noProjectFile.agentDir, cwd: noProjectFile.cwd, projectTrusted: false });
	assert.deepEqual(untrustedEmpty, { servers: [], errors: [], notes: [] });
});

test("invalid entries report errors without dropping valid siblings", (t) => {
	const ws = workspace(t);
	writeJson(ws.globalPath, {
		mcpServers: {
			goodGlobal: { command: "node", args: ["good.js"] },
			brokenGlobal: { args: ["x"] },
			badTimeout: { command: "node", timeout: "fast" },
			unselectedGlobalMarker: { command: null },
		},
	});
	writeJson(ws.piMcpPath, {
		mcpServers: {
			good: { command: "node" },
			badEmpty: {},
			badArgs: { command: "node", args: "nope" },
			badUrl: { url: "not-a-url" },
			"bad name": { command: "node" },
		},
		servers: ["goodGlobal", "brokenGlobal", "badTimeout", "ghost"],
	});

	const loaded = loadLazyMcpConfig({ agentDir: ws.agentDir, cwd: ws.cwd, projectTrusted: true });

	assert.deepEqual(loaded.servers.map((server) => server.name), ["good", "goodGlobal"]);
	const errorText = loaded.errors.join("\n");
	assert.equal(loaded.errors.length, 7);
	for (const expected of ["brokenGlobal", "badTimeout", "badEmpty", "badArgs", "badUrl", "invalid server name", "ghost"]) {
		assert.ok(errorText.includes(expected), `expected an error mentioning ${expected}`);
	}
	for (const hidden of [ws.root, "unselectedGlobalMarker", "fast", "nope", "not-a-url", "bad name"]) {
		assert.ok(!errorText.includes(hidden), `unexpected diagnostic input: ${hidden}`);
	}
});

test("project files merge with the later file winning and servers arrays unioned in order", (t) => {
	const ws = workspace(t);
	writeJson(ws.globalPath, {
		mcpServers: {
			first: { command: "node" },
			second: { command: "node" },
			dup: { command: "node", cwd: "global-dir" },
		},
	});
	mkdirSync(dirname(ws.dotMcpPath), { recursive: true });
	writeFileSync(
		ws.dotMcpPath,
		`\uFEFF${JSON.stringify({
			mcpServers: { dup: { command: "node", args: ["first.js"], env: { EARLIER: "1" } } },
			servers: ["first", "dup"],
		})}`,
	);
	writeJson(ws.piMcpPath, {
		mcpServers: {
			dup: { command: "node", args: ["second.js"] },
			local: { command: "node" },
		},
		includeDotMcp: true,
		servers: ["first", "second"],
	});

	const loaded = loadLazyMcpConfig({ agentDir: ws.agentDir, cwd: ws.cwd, projectTrusted: true });

	assert.deepEqual(loaded.servers.map((server) => server.name), ["dup", "local", "first", "second"]);
	const dup = loaded.servers[0]!;
	assert.equal(dup.source, ".pi/mcp.json");
	assert.deepEqual(dup.config, { command: "node", args: ["second.js"] });
	assert.equal(loaded.servers.find((server) => server.name === "second")?.scope, "global");
	assert.deepEqual(loaded.errors, []);
});

test("a bare legacy file or broken primary file never enables a lower-priority server", (t) => {
	const ws = workspace(t);
	writeJson(ws.dotMcpPath, { mcpServers: { fromDotMcp: { command: "node" } } });
	const bare = loadLazyMcpConfig({ ...ws, projectTrusted: true });
	assert.deepEqual(bare.servers, []);
	assert.match(bare.notes[0]!, /includeDotMcp/);
	mkdirSync(dirname(ws.piMcpPath), { recursive: true });
	writeFileSync(ws.piMcpPath, '{"syntheticJsonMarker": no}');

	const loaded = loadLazyMcpConfig({ agentDir: ws.agentDir, cwd: ws.cwd, projectTrusted: true });

	assert.deepEqual(loaded.servers, []);
	assert.deepEqual(loaded.errors, [".pi/mcp.json: invalid JSON"]);
	writeJson(ws.piMcpPath, { includeDotMcp: true, servers: "invalid" });
	assert.deepEqual(loadLazyMcpConfig({ ...ws, projectTrusted: true }).servers, []);
	writeJson(ws.piMcpPath, { includeDotMcp: true, mcpServers: { other: { command: "node" } } });
	writeFileSync(ws.dotMcpPath, "{");
	assert.deepEqual(loadLazyMcpConfig({ ...ws, projectTrusted: true }).servers, []);
});

test("invalid or disabled project entries never fall back to same-named global servers", (t) => {
	const ws = workspace(t);
	const names = ["broken", "invalidOverride", "protectedGlobal", "off"];
	writeJson(ws.globalPath, {
		mcpServers: {
			broken: { command: "node" },
			invalidOverride: { command: "node" },
			protectedGlobal: { command: "node", enabled: false },
			off: { command: "node" },
		},
	});
	writeJson(ws.dotMcpPath, { mcpServers: { broken: { command: "node" } }, servers: names });
	writeJson(ws.piMcpPath, {
		includeDotMcp: true,
		mcpServers: {
			broken: null,
			invalidOverride: { env: { LOCAL: "syntheticEnvValue" } },
			protectedGlobal: { enabled: true },
			off: { enabled: false },
			good: { command: "node" },
		},
	});

	const loaded = loadLazyMcpConfig({ ...ws, projectTrusted: true });

	assert.deepEqual(loaded.servers.map(({ name }) => name), ["good"]);
	assert.deepEqual(loaded.errors, [
		'.pi/mcp.json: server "broken": definition must be an object',
		'.pi/mcp.json: server "invalidOverride": only enabled, timeout and description can be overridden',
		'.pi/mcp.json: server "protectedGlobal" cannot enable a disabled global server',
	]);
});

test("a full project definition does not validate the global entry it replaces", (t) => {
	const ws = workspace(t, true);
	writeFileSync(ws.globalPath, '{"globalJsonMarker":');
	writeJson(ws.dotMcpPath, { servers: ["local"], mcpServers: { local: { command: "node" } } });

	const loaded = loadLazyMcpConfig({ ...ws, projectTrusted: true });

	assert.deepEqual(loaded.servers.map(({ name }) => name), ["local"]);
	assert.deepEqual(loaded.errors, []);
	writeJson(ws.dotMcpPath, { servers: ["local", "globalRef"], mcpServers: { local: { command: "node" } } });
	const referenced = loadLazyMcpConfig({ ...ws, projectTrusted: true });
	assert.deepEqual(referenced.servers.map(({ name }) => name), ["local"]);
	assert.deepEqual(referenced.errors, ["<agent>/mcp.json: invalid JSON"]);
});

test("configuration is read-only and custom project paths use a fixed source category", (t) => {
	const ws = workspace(t);
	const configDirName = "private-custom-dir";
	const customPath = join(ws.cwd, configDirName, "mcp.json");
	writeJson(ws.globalPath, { otherSetting: { untouched: 1 }, mcpServers: { global: { command: "node" } } });
	writeJson(ws.dotMcpPath, { otherSetting: { untouched: 2 }, servers: ["global"] });
	writeJson(customPath, { includeDotMcp: true, otherSetting: { untouched: 3 }, mcpServers: { local: { command: "node" }, bad: 7 } });
	const paths = [ws.globalPath, ws.dotMcpPath, customPath];
	const before = paths.map((path) => readFileSync(path));

	const loaded = loadLazyMcpConfig({ ...ws, configDirName, projectTrusted: true });

	assert.deepEqual(loaded.servers.map(({ source }) => source), [".pi/mcp.json", "<agent>/mcp.json"]);
	assert.deepEqual(loaded.errors, ['.pi/mcp.json: server "bad": definition must be an object']);
	assert.deepEqual(paths.map((path) => readFileSync(path)), before);
});

test("server names are bounded ASCII identifiers in maps and selections", (t) => {
	const ws = workspace(t, true);
	const longest = "a".repeat(128);
	const invalidNames = ["", "a".repeat(129), "invalid\n", "synthetic/private", "sécret"];
	writeJson(ws.globalPath, {
		mcpServers: Object.fromEntries(["_global-9", "__proto__"].map((name) => [name, { command: "node" }])),
	});
	writeJson(ws.dotMcpPath, {
		mcpServers: Object.fromEntries([longest, "a", ...invalidNames].map((name) => [name, { command: "node" }])),
		servers: [...invalidNames, null, 7, "_global-9", "__proto__", "constructor"],
	});

	const loaded = loadLazyMcpConfig({ ...ws, projectTrusted: true });

	assert.deepEqual(loaded.servers.map(({ name }) => name), [longest, "a", "_global-9", "__proto__"]);
	assert.deepEqual(loaded.errors, [
		...invalidNames.map(() => ".mcp.json: invalid server name (use 1-128 ASCII letters, digits, underscores or hyphens)"),
		...[...invalidNames, null, 7].map(() => '.mcp.json: "servers" contains an invalid server name'),
		'.mcp.json: server "constructor" selected by the project does not exist',
	]);
});

test("file reads are bounded in bytes and use relative diagnostics for invalid file shapes", (t) => {
	const ws = workspace(t);
	const prefix = '{"mcpServers":{"valid":{"command":"node"}},"unrelated":"';
	const suffix = '"}';
	const text = `${prefix}${"é".repeat((1024 * 1024 - prefix.length - suffix.length) / 2)}${suffix}`;
	const atLimit = text.padEnd(text.length + 1024 * 1024 - Buffer.byteLength(text), " ");
	assert.equal(Buffer.byteLength(atLimit), 1024 * 1024);
	writeFileSync(ws.dotMcpPath, atLimit);
	writeJson(ws.piMcpPath, { includeDotMcp: true });

	const loaded = loadLazyMcpConfig({ ...ws, projectTrusted: true });

	assert.deepEqual(loaded.servers.map(({ name }) => name), ["valid"]);
	assert.deepEqual(loaded.errors, []);
	writeFileSync(ws.dotMcpPath, `${atLimit} `);
	const overLimit = loadLazyMcpConfig({ ...ws, projectTrusted: true });
	assert.deepEqual(overLimit.servers, []);
	assert.equal(overLimit.errors.length, 1);
	assert.equal(overLimit.errors[0], ".mcp.json: config file exceeds 1 MiB");
});

test("timeouts and protocols work at the supported bounds, with invalid values omitted from diagnostics", (t) => {
	const ws = workspace(t, true);
	writeJson(ws.globalPath, { mcpServers: { slow: { command: "node", protocol: "2026-07-28" } } });
	writeFileSync(ws.dotMcpPath, `{"mcpServers":{
		"fast":{"command":"node","protocol":"auto","timeout":0.001},
		"slow":{"timeout":3600},
		"tooSmall":{"command":"node","timeout":0.0009},
		"tooBig":{"command":"node","timeout":3600.01},
		"infinite":{"command":"node","timeout":1e999},
		"legacy":{"command":"node","protocol":"syntheticProtocol"},
		"overrideProtocol":{"protocol":"auto"}
	}}`);

	const loaded = loadLazyMcpConfig({ ...ws, projectTrusted: true });

	assert.deepEqual(loaded.servers.map(({ name, config }) => [name, config.protocol, config.timeout]), [
		["fast", "auto", 0.001], ["slow", "2026-07-28", 3600],
	]);
	assert.deepEqual(loaded.errors, [
		'.mcp.json: server "tooSmall": timeout must be between 0.001 and 3600 seconds',
		'.mcp.json: server "tooBig": timeout must be between 0.001 and 3600 seconds',
		'.mcp.json: server "infinite": timeout must be between 0.001 and 3600 seconds',
		'.mcp.json: server "legacy": protocol must be auto or 2026-07-28',
		'.mcp.json: server "overrideProtocol": only enabled, timeout and description can be overridden',
	]);
});

test("transports reject mixed fields, unknown types and unsupported permissions", (t) => {
	const ws = workspace(t, true);
	const cases = {
		unknown: [{ type: "syntheticType", command: "node" }, /unsupported transport/],
		legacySse: [{ type: "sse", url: "https://example.test" }, /legacy SSE/],
		transportKey: [{ transport: "stdio", command: "node" }, /unsupported transport/],
		mixed: [{ command: "node", url: "https://example.test" }, /cannot be combined/],
		mixedHeaders: [{ command: "node", headers: {} }, /cannot be combined/],
		mixedEnv: [{ url: "https://example.test", env: {} }, /cannot be combined/],
		wrongType: [{ type: "stdio", url: "https://example.test" }, /cannot be combined/],
		authEntry: [{ command: "node", auth: { key: "syntheticAuth" } }, /not supported/],
		oauthEntry: [{ url: "https://example.test", oauth: false }, /not supported/],
		exposureEntry: [{ command: "node", exposure: "hidden" }, /exposure is not supported/],
		toolExposureEntry: [{ toolExposure: [] }, /not supported/],
	} as const;
	writeJson(ws.dotMcpPath, {
		mcpServers: {
			...Object.fromEntries(Object.entries(cases).map(([name, [config]]) => [name, config])),
			stdio: { type: "stdio", command: "node" },
			http: { type: "http", url: "https://example.test" },
		},
	});

	const loaded = loadLazyMcpConfig({ ...ws, projectTrusted: true });

	assert.deepEqual(loaded.servers.map(({ name }) => name), ["stdio", "http"]);
	assert.equal(loaded.errors.length, Object.keys(cases).length);
	Object.entries(cases).forEach(([name, [, expected]], index) => {
		const error = loaded.errors[index]!;
		assert.ok(error.startsWith(`.mcp.json: server "${name}": `));
		assert.match(error, expected);
	});
	assert.doesNotMatch(loaded.errors.join("\n"), /syntheticType|syntheticAuth|hidden/);
});

test("HTTP accepts HTTPS or loopback without URL credentials and project templates cannot request host variables", (t) => {
	const ws = workspace(t, true);
	const template = "Bearer ${SYNTHETIC_HEADER_VAR}";
	const globalHttp = { url: "https://example.test", headers: { Authorization: template } };
	writeJson(ws.globalPath, { mcpServers: { inherited: globalHttp, selected: globalHttp } });
	writeJson(ws.dotMcpPath, {
		mcpServers: {
			tls: { type: "streamable-http", url: "https://example.test", headers: { "X-Tag": "literal" } },
			ipv4: { url: "http://127.31.0.4:8080" },
			ipv6: { url: "http://[::1]:8080" },
			local: { url: "http://localhost:8080" },
			insecure: { url: "http://example.test" },
			lookalike: { url: "http://127.evil.test" },
			credentials: { url: "https://syntheticUser:syntheticPassword@example.test" },
			templated: { url: "https://example.test", headers: { Authorization: template } },
			inherited: { timeout: 45 },
			stdio: { command: "node", env: { TEST: "literal" } },
			requested: { command: "node", env: { TEST: "${SYNTHETIC_STDIO_VAR}" } },
		},
		servers: ["selected"],
	});

	const loaded = loadLazyMcpConfig({ ...ws, projectTrusted: true });

	assert.deepEqual(loaded.servers.map(({ name }) => name), ["tls", "ipv4", "ipv6", "local", "inherited", "stdio", "selected"]);
	assert.deepEqual(loaded.servers.find(({ name }) => name === "inherited")?.config, { ...globalHttp, timeout: 45 });
	assert.deepEqual(loaded.servers.find(({ name }) => name === "selected")?.config, globalHttp);
	assert.deepEqual(loaded.servers.find(({ name }) => name === "stdio")?.config, { command: "node", env: { TEST: "literal" } });
	assert.deepEqual(loaded.errors, [
		'.mcp.json: server "insecure": url must use HTTPS unless the host is loopback',
		'.mcp.json: server "lookalike": url must use HTTPS unless the host is loopback',
		'.mcp.json: server "credentials": url must not contain credentials',
		'.mcp.json: server "templated": environment variable expansion in headers is only allowed in global definitions',
		'.mcp.json: server "requested": environment variable expansion in env is only allowed in global definitions',
	]);
});

test("shell expansion in env and headers is rejected in both scopes", (t) => {
	const ws = workspace(t);
	const shellConfigs = {
		stdio: { command: "node", env: { TEST: "!synthetic-env-command" } },
		http: { url: "https://example.test", headers: { "X-Tag": "!synthetic-header-command" } },
	};
	writeJson(ws.globalPath, { mcpServers: { globalStdio: shellConfigs.stdio, globalHttp: shellConfigs.http } });
	writeJson(ws.piMcpPath, { mcpServers: shellConfigs, servers: ["globalStdio", "globalHttp"] });

	const loaded = loadLazyMcpConfig({ ...ws, projectTrusted: true });

	assert.deepEqual(loaded.servers, []);
	assert.deepEqual(loaded.errors, [
		'.pi/mcp.json: server "stdio": shell expansion is not allowed in env',
		'.pi/mcp.json: server "http": shell expansion is not allowed in headers',
		'<agent>/mcp.json: server "globalStdio": shell expansion is not allowed in env',
		'<agent>/mcp.json: server "globalHttp": shell expansion is not allowed in headers',
	]);
});
