import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { loadLazyMcpConfig } from "../src/config.ts";

function workspace(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "mcp-lazy-config-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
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
	assert.equal(local.source, ws.piMcpPath);
	assert.equal(local.config.command, "node");
	assert.deepEqual(local.config.args, ["local.js"]);
	assert.equal(local.config.description, "local server");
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
	writeJson(ws.dotMcpPath, { servers: ["beta"] });

	const loaded = loadLazyMcpConfig({ agentDir: ws.agentDir, cwd: ws.cwd, projectTrusted: true });

	assert.deepEqual(loaded.servers.map((server) => server.name), ["beta"]);
	const beta = loaded.servers[0]!;
	assert.equal(beta.scope, "global");
	assert.equal(beta.source, ws.globalPath);
	assert.deepEqual(beta.config.args, ["beta.js"]);
	assert.deepEqual(loaded.errors, []);
});

test("an override-only project entry merges the global server and selects it", (t) => {
	const ws = workspace(t);
	writeJson(ws.globalPath, {
		mcpServers: {
			shared: { command: "node", args: ["shared.js"], env: { GLOBAL: "1" }, description: "shared global" },
			untouched: { command: "node", args: ["untouched.js"] },
		},
	});
	writeJson(ws.dotMcpPath, {
		mcpServers: {
			shared: { timeout: 30, env: { PROJECT: "2" } },
			ghost: { enabled: true },
		},
	});

	const loaded = loadLazyMcpConfig({ agentDir: ws.agentDir, cwd: ws.cwd, projectTrusted: true });

	assert.deepEqual(loaded.servers.map((server) => server.name), ["shared"]);
	const shared = loaded.servers[0]!;
	assert.equal(shared.scope, "project");
	assert.equal(shared.source, ws.dotMcpPath);
	assert.deepEqual(shared.config, {
		command: "node",
		args: ["shared.js"],
		env: { PROJECT: "2" },
		description: "shared global",
		timeout: 30,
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
	writeJson(ws.globalPath, { mcpServers: { globalOnly: { command: "node" } } });
	writeJson(ws.piMcpPath, { mcpServers: { local: { command: "node" } } });

	const untrusted = loadLazyMcpConfig({ agentDir: ws.agentDir, cwd: ws.cwd, projectTrusted: false });
	assert.deepEqual(untrusted.servers, []);
	assert.equal(untrusted.notes.length, 1);
	assert.match(untrusted.notes[0]!, /not trusted/);
	assert.ok(untrusted.notes[0]!.includes(ws.piMcpPath));
	assert.deepEqual(untrusted.errors, []);

	const noProjectFile = workspace(t);
	writeJson(noProjectFile.globalPath, { mcpServers: { globalOnly: { command: "node" } } });
	const trustedEmpty = loadLazyMcpConfig({ agentDir: noProjectFile.agentDir, cwd: noProjectFile.cwd, projectTrusted: false });
	assert.deepEqual(trustedEmpty.servers, []);
	assert.deepEqual(trustedEmpty.notes, []);
});

test("invalid entries report errors without dropping valid siblings", (t) => {
	const ws = workspace(t);
	writeJson(ws.globalPath, {
		mcpServers: {
			goodGlobal: { command: "node", args: ["good.js"] },
			brokenGlobal: { args: ["x"] },
			badTimeout: { command: "node", timeout: "fast" },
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
		servers: ["goodGlobal", "ghost"],
	});

	const loaded = loadLazyMcpConfig({ agentDir: ws.agentDir, cwd: ws.cwd, projectTrusted: true });

	assert.deepEqual(loaded.servers.map((server) => server.name), ["good", "goodGlobal"]);
	const errorText = loaded.errors.join("\n");
	for (const expected of ["brokenGlobal", "badTimeout", "badEmpty", "badArgs", "badUrl", "bad name", "ghost"]) {
		assert.ok(errorText.includes(expected), `expected an error mentioning ${expected}`);
	}
});

test("project files merge with the later file winning and servers arrays unioned in order", (t) => {
	const ws = workspace(t);
	writeJson(ws.globalPath, {
		mcpServers: {
			first: { command: "node" },
			second: { command: "node" },
		},
	});
	mkdirSync(dirname(ws.dotMcpPath), { recursive: true });
	writeFileSync(
		ws.dotMcpPath,
		`\uFEFF${JSON.stringify({
			mcpServers: { dup: { command: "node", args: ["first.js"] } },
			servers: ["first"],
		})}`,
	);
	writeJson(ws.piMcpPath, {
		mcpServers: {
			dup: { command: "node", args: ["second.js"] },
			local: { command: "node" },
		},
		servers: ["first", "second"],
	});

	const loaded = loadLazyMcpConfig({ agentDir: ws.agentDir, cwd: ws.cwd, projectTrusted: true });

	assert.deepEqual(loaded.servers.map((server) => server.name), ["dup", "local", "first", "second"]);
	const dup = loaded.servers[0]!;
	assert.equal(dup.source, ws.piMcpPath);
	assert.deepEqual(dup.config.args, ["second.js"]);
	assert.equal(loaded.servers.find((server) => server.name === "second")?.scope, "global");
	assert.deepEqual(loaded.errors, []);
});

test("a malformed project file reports an error while the other project file still loads", (t) => {
	const ws = workspace(t);
	writeJson(ws.dotMcpPath, { mcpServers: { fromDotMcp: { command: "node" } } });
	mkdirSync(dirname(ws.piMcpPath), { recursive: true });
	writeFileSync(ws.piMcpPath, "{ not json");

	const loaded = loadLazyMcpConfig({ agentDir: ws.agentDir, cwd: ws.cwd, projectTrusted: true });

	assert.deepEqual(loaded.servers.map((server) => server.name), ["fromDotMcp"]);
	assert.equal(loaded.errors.length, 1);
	assert.ok(loaded.errors[0]!.includes(ws.piMcpPath));
});
