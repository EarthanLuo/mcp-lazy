import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { executeMcpTool } from "../src/gateway.ts";
import { McpServerPool } from "../src/pool.ts";
import type { LoadedConfig, ServerDefinition } from "../src/types.ts";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const FAKE_SERVER_SOURCE = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const startLog = process.argv[2];
const callLog = process.argv[3];
const mode = process.argv[4] ?? "normal";
appendFileSync(startLog, "started\\n");

const hugeProperties = {};
for (let i = 0; i < 70; i++) {
  hugeProperties["param" + i] = { type: "string", description: "Detailed schema text for parameter " + i + " " + "detail ".repeat(40) };
}

const normalTools = [
  {
    name: "echo",
    description: "Echo text\\nsecond line",
    inputSchema: { type: "object", properties: { text: { type: "string" }, limit: { type: "number" } }, required: ["text"], additionalProperties: false },
  },
  {
    name: "describeMe",
    description: "First line\\nFull second line for describe",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query details" },
        filters: { type: "array", items: { type: "string" } },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  { name: "big", description: "Returns huge unicode text", inputSchema: { type: "object", properties: {} } },
  { name: "multi", description: "Returns text blocks and an image", inputSchema: { type: "object", properties: {} } },
  { name: "structured", description: "Returns structured content only", inputSchema: { type: "object", properties: {} } },
  { name: "errBig", description: "Returns a huge error", inputSchema: { type: "object", properties: {} } },
  { name: "hugeSchema", description: "Has a huge schema", inputSchema: { type: "object", properties: hugeProperties, required: ["param0"] } },
];

const manyTools = Array.from({ length: 240 }, (_, i) => ({
  name: "tool" + i,
  description: "Description for tool " + i + " " + "d".repeat(100),
  inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
}));

const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");

createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const message = JSON.parse(trimmed);
  if (message.id === undefined) return;
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0.1.0" } } });
    return;
  }
  if (message.method === "tools/list") {
    send({ jsonrpc: "2.0", id: message.id, result: { tools: mode === "many" ? manyTools : normalTools } });
    return;
  }
  if (message.method === "tools/call") {
    const name = message.params?.name;
    appendFileSync(callLog, name + "\\n");
    const args = message.params?.arguments ?? {};
    let result;
    if (name === "echo") {
      result = { content: [{ type: "text", text: "echo: " + String(args.text ?? "") }] };
    } else if (name === "big") {
      result = { content: [{ type: "text", text: "HEAD-" + "汉字🙂".repeat(6000) + "-TAIL" }] };
    } else if (name === "multi") {
      result = {
        content: [
          { type: "text", text: "first-text-block" },
          { type: "text", text: "BIG-" + "🦀".repeat(7000) + "-END" },
          { type: "image", data: "${PNG}", mimeType: "image/png" },
        ],
      };
    } else if (name === "structured") {
      result = { structuredContent: { payload: "STRUCT-" + "数".repeat(10000) + "-DONE", items: [1, 2, 3] } };
    } else if (name === "errBig") {
      result = { isError: true, content: [{ type: "text", text: "ERR-" + "错".repeat(10000) + "-ENDERR" }] };
    } else {
      result = { content: [{ type: "text", text: "called " + String(name) }] };
    }
    send({ jsonrpc: "2.0", id: message.id, result });
    return;
  }
  if (message.method === "ping") {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
    return;
  }
  send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found: " + message.method } });
}).on("close", () => process.exit(0));
`;

const EMPTY_LOADED: LoadedConfig = { servers: [], errors: [], notes: [] };
const WORKSPACE_PREFIX = "mcp-lazy-gateway-";

function samePath(a: string, b: string): boolean {
	const left = resolve(a);
	const right = resolve(b);
	return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function safeRemoveWorkspace(dir: string): void {
	const resolved = resolve(dir);
	if (!samePath(dirname(resolved), tmpdir()) || !basename(resolved).startsWith(WORKSPACE_PREFIX)) {
		throw new Error(`refusing to remove unexpected workspace: ${dir}`);
	}
	rmSync(resolved, { recursive: true, force: true });
}

function removeGeneratedOutput(path: string): void {
	const file = resolve(path);
	const dir = dirname(file);
	const parent = dirname(dir);
	if (!samePath(parent, tmpdir()) || !basename(dir).startsWith("pi-mcp-lazy-") || basename(file) !== "output.txt") {
		throw new Error(`refusing to remove unexpected temp path: ${path}`);
	}
	rmSync(dir, { recursive: true, force: true });
}

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), WORKSPACE_PREFIX));
}

function setupPool(t: TestContext, dir: string, defs: ServerDefinition[]): McpServerPool {
	const pool = new McpServerPool(dir);
	pool.setServers(defs);
	t.after(async () => {
		await pool.closeAll();
		safeRemoveWorkspace(dir);
	});
	return pool;
}

function makeServer(
	dir: string,
	name: string,
	script: string,
	mode?: string,
): { def: ServerDefinition; startLog: string; callLog: string } {
	const startLog = join(dir, `${name}.start.log`);
	const callLog = join(dir, `${name}.calls.log`);
	const def: ServerDefinition = {
		name,
		config: {
			command: process.execPath,
			args: [script, startLog, callLog, ...(mode ? [mode] : [])],
			timeout: 10,
		},
		source: join(dir, "mcp.json"),
		scope: "project",
	};
	return { def, startLog, callLog };
}

function readLog(path: string): string[] {
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
}

function savedPath(result: Awaited<ReturnType<typeof executeMcpTool>>): string {
	assert.equal(result.details.saved, true);
	assert.ok(!("fullOutputPath" in result.details), "persistent metadata should not duplicate machine paths");
	const path = textOf(result).match(/\[Full output: (.+)\]$/)?.[1];
	assert.ok(path, "the returned preview must point to the complete output");
	return path;
}

function trackOutput(t: TestContext, path: unknown): void {
	if (typeof path !== "string") return;
	const file = resolve(path);
	const dir = dirname(file);
	if (!samePath(dirname(dir), tmpdir()) || !basename(dir).startsWith("pi-mcp-lazy-") || basename(file) !== "output.txt") {
		throw new Error(`unexpected generated output path: ${path}`);
	}
	t.after(() => removeGeneratedOutput(file));
}

function textOf(result: { content: { type: string; text?: string }[] }): string {
	return result.content
		.filter((item) => item.type === "text")
		.map((item) => item.text ?? "")
		.join("\n");
}

test("tools shows compact signatures and describe shows full schema without calling the tool or other servers", async (t) => {
	const dir = tempDir();
	const script = join(dir, "fake-server.mjs");
	writeFileSync(script, FAKE_SERVER_SOURCE);
	const fake = makeServer(dir, "fake", script);
	const other = makeServer(dir, "other", script);
	const pool = setupPool(t, dir, [fake.def, other.def]);

	assert.equal(pool.list().every((server) => server.state === "stopped"), true);

	const toolsResult = await executeMcpTool(pool, EMPTY_LOADED, { action: "tools", server: "fake" });
	const toolsText = textOf(toolsResult);
	assert.ok(toolsText.includes("- echo(text: string, limit?: number): Echo text"));
	assert.equal(toolsText.includes("second line"), false);
	assert.ok(toolsText.includes("- describeMe(query: string, filters?: string[]): First line"));
	assert.equal(toolsText.includes("Full second line for describe"), false);
	assert.deepEqual(toolsResult.details, {
		version: 1, action: "tools", server: "fake", tools: 7,
		before: "stopped", after: "running", isError: false, outcome: "ok", textBytes: Buffer.byteLength(toolsText),
	});
	assert.equal(readLog(fake.startLog).length, 1);
	assert.equal(existsSync(other.startLog), false, "only the selected server starts");
	assert.equal(pool.list().find((server) => server.name === "other")?.state, "stopped");

	const describeResult = await executeMcpTool(pool, EMPTY_LOADED, {
		action: "describe",
		server: "fake",
		tool: "describeMe",
	});
	const describeText = textOf(describeResult);
	assert.ok(describeText.includes('MCP tool "describeMe" on server "fake":'));
	assert.ok(describeText.includes("signature: describeMe(query: string, filters?: string[])"));
	assert.ok(describeText.includes("First line\nFull second line for describe"));
	assert.ok(describeText.includes('"description": "Search query details"'));
	assert.ok(describeText.includes('"additionalProperties": false'));
	assert.ok(describeText.includes('"readOnlyHint": true'));
	assert.ok(describeText.includes("inputSchema:"));
	assert.deepEqual(describeResult.details, {
		version: 1, action: "describe", server: "fake", tool: "describeMe", tools: 7,
		before: "running", after: "running", isError: false, outcome: "ok", textBytes: Buffer.byteLength(describeText),
	});
	assert.equal(readLog(fake.callLog).length, 0, "describe must not call the target tool");
	assert.equal(readLog(fake.startLog).length, 1, "describe reuses the cached connection");

	const again = await executeMcpTool(pool, EMPTY_LOADED, { action: "tools", server: "fake" });
	assert.ok(textOf(again).includes("- describeMe("));
	assert.equal(readLog(fake.startLog).length, 1, "tools and describe share the connection cache");

	const missingTool = await executeMcpTool(pool, EMPTY_LOADED, {
		action: "describe",
		server: "fake",
		tool: "missing",
	});
	assert.equal(missingTool.isError, true);
	assert.equal(missingTool.details.isError, true);
	assert.match(textOf(missingTool), /has no tool "missing"/);
	assert.equal(readLog(fake.callLog).length, 0);

	const missingArgs = await executeMcpTool(pool, EMPTY_LOADED, { action: "describe", server: "fake" });
	assert.equal(missingArgs.isError, true);
	assert.match(textOf(missingArgs), /describe action requires a tool name/);
});

test("invalid and operator-only model actions cannot start a server; basic schema mismatches never dispatch", async (t) => {
	const dir = tempDir();
	const script = join(dir, "fake-server.mjs");
	writeFileSync(script, FAKE_SERVER_SOURCE);
	const fake = makeServer(dir, "fake", script);
	const pool = setupPool(t, dir, [fake.def]);
	const call = { action: "call", server: "fake", tool: "echo" };
	for (const input of [
		{ action: "connect", server: "fake" }, { action: "refresh", server: "fake" },
		{ ...call, server: "unselected" }, { ...call, args: [] }, { ...call, args: null },
		{ ...call, args: { text: Infinity } }, { ...call, args: { text: "🙂".repeat(66000) } },
		{ ...call, extra: "unexpected" }, { action: "list", server: "fake" },
	]) {
		const result = await executeMcpTool(pool, EMPTY_LOADED, input);
		assert.equal(result.isError, true);
		assert.equal(result.details.outcome, "error");
	}
	assert.equal(existsSync(fake.startLog), false);
	for (const args of [{}, { text: 3 }, { text: "test", extra: true }]) {
		const result = await executeMcpTool(pool, EMPTY_LOADED, { ...call, args });
		assert.equal(result.details.code, "invalid");
		assert.match(textOf(result), /inputSchema/);
	}
	assert.equal(existsSync(fake.callLog), false);
	const valid = await executeMcpTool(pool, EMPTY_LOADED, { ...call, args: { text: "test" } });
	assert.equal(textOf(valid), "echo: test");
	assert.deepEqual(readLog(fake.callLog), ["echo"]);
});

test("operator previews do not persist full output or silently repeat the call", async (t) => {
	const dir = tempDir();
	const script = join(dir, "fake-server.mjs");
	writeFileSync(script, FAKE_SERVER_SOURCE);
	const fake = makeServer(dir, "fake", script);
	const pool = setupPool(t, dir, [fake.def]);
	const catalog = await pool.listTools("fake");
	let writes = 0;
	const result = await executeMcpTool(pool, EMPTY_LOADED, { action: "call", server: "fake", tool: "big" }, {
		caller: "operator", catalog, saveOutput: async () => { writes++; return "unwanted"; },
	});
	assert.equal(result.details.outcome, "ok");
	assert.equal(result.details.saved, false);
	assert.equal(writes, 0);
	assert.ok(Buffer.byteLength(textOf(result)) <= 4000);
	assert.deepEqual(readLog(fake.callLog), ["big"]);
});

test("call truncates large unicode output once, keeps head and tail, and saves the full text", async (t) => {
	const dir = tempDir();
	const script = join(dir, "fake-server.mjs");
	writeFileSync(script, FAKE_SERVER_SOURCE);
	const fake = makeServer(dir, "fake", script);
	const pool = setupPool(t, dir, [fake.def]);

	const result = await executeMcpTool(pool, EMPTY_LOADED, { action: "call", server: "fake", tool: "big", args: {} });
	const text = textOf(result);
	assert.equal(result.content.length, 1);
	assert.equal(result.isError, undefined);
	assert.ok(Buffer.byteLength(text, "utf8") <= 20 * 1024);
	assert.ok(text.includes("Warning: output truncated"));
	assert.ok(text.includes("HEAD-"));
	assert.ok(text.includes("-TAIL"));
	assert.ok(text.includes("chars truncated"));
	assert.equal(text.includes("\uFFFD"), false);
	assert.equal(result.details.truncated, true);
	const fullOutputPath = savedPath(result);
	trackOutput(t, fullOutputPath);
	assert.ok(text.includes(`[Full output: ${fullOutputPath}]`));
	assert.equal(JSON.stringify(result.details).includes("HEAD-"), false, "details must not duplicate the full text");
	assert.ok(JSON.stringify(result.details).length < 1000);
	assert.deepEqual(readLog(fake.callLog), ["big"], "the side-effecting call runs exactly once");
	const fullText = readFileSync(fullOutputPath as string, "utf8");
	assert.equal(fullText, `HEAD-${"汉字🙂".repeat(6000)}-TAIL`);
});

test("call limits combined text blocks, preserves images untouched and never saves image data", async (t) => {
	const dir = tempDir();
	const script = join(dir, "fake-server.mjs");
	writeFileSync(script, FAKE_SERVER_SOURCE);
	const fake = makeServer(dir, "fake", script);
	const pool = setupPool(t, dir, [fake.def]);

	const result = await executeMcpTool(pool, EMPTY_LOADED, { action: "call", server: "fake", tool: "multi", args: {} });
	assert.equal(result.content.length, 2);
	const textItem = result.content[0]!;
	assert.equal(textItem.type, "text");
	const text = textItem.type === "text" ? textItem.text : "";
	assert.ok(Buffer.byteLength(text, "utf8") <= 20 * 1024);
	assert.ok(text.includes("first-text-block"));
	assert.ok(text.includes("BIG-"));
	assert.ok(text.includes("-END"));
	assert.ok(text.includes("chars truncated"));
	const imageItem = result.content[1]!;
	assert.equal(imageItem.type, "image");
	if (imageItem.type === "image") {
		assert.equal(imageItem.mimeType, "image/png");
		assert.equal(imageItem.data, PNG);
	}
	assert.equal(result.details.truncated, true);
	const fullOutputPath = savedPath(result);
	trackOutput(t, fullOutputPath);
	assert.equal(JSON.stringify(result.details).includes(PNG), false);
	const fullText = readFileSync(fullOutputPath as string, "utf8");
	assert.equal(fullText, `first-text-block\nBIG-${"🦀".repeat(7000)}-END`);
	assert.equal(fullText.includes(PNG), false, "images are not written to the text temp file");
	assert.deepEqual(readLog(fake.callLog), ["multi"]);
});

test("structuredContent fallback and error results are limited", async (t) => {
	const dir = tempDir();
	const script = join(dir, "fake-server.mjs");
	writeFileSync(script, FAKE_SERVER_SOURCE);
	const fake = makeServer(dir, "fake", script);
	const pool = setupPool(t, dir, [fake.def]);

	const structured = await executeMcpTool(pool, EMPTY_LOADED, {
		action: "call",
		server: "fake",
		tool: "structured",
		args: {},
	});
	const structuredText = textOf(structured);
	assert.ok(Buffer.byteLength(structuredText, "utf8") <= 20 * 1024);
	assert.ok(structuredText.includes("chars truncated"));
	assert.ok(structuredText.includes("STRUCT-"));
	assert.ok(structuredText.includes("-DONE"));
	assert.equal(structured.details.truncated, true);
	const structuredPath = savedPath(structured);
	assert.equal(typeof structuredPath, "string");
	trackOutput(t, structuredPath);
	const structuredJson = JSON.parse(readFileSync(structuredPath as string, "utf8"));
	assert.deepEqual(structuredJson, {
		payload: `STRUCT-${"数".repeat(10000)}-DONE`,
		items: [1, 2, 3],
	});
	assert.equal(JSON.stringify(structured.details).includes("STRUCT-"), false);

	const error = await executeMcpTool(pool, EMPTY_LOADED, {
		action: "call",
		server: "fake",
		tool: "errBig",
		args: {},
	});
	assert.equal(error.isError, true);
	assert.equal(error.details.isError, true);
	assert.equal(error.details.truncated, true);
	assert.equal(error.details.server, "fake");
	assert.equal(error.details.tool, "errBig");
	const errorText = textOf(error);
	assert.ok(Buffer.byteLength(errorText, "utf8") <= 20 * 1024);
	assert.ok(errorText.includes("ERR-"));
	assert.ok(errorText.includes("-ENDERR"));
	assert.ok(errorText.includes("chars truncated"));
	const errorPath = savedPath(error);
	assert.equal(typeof errorPath, "string");
	trackOutput(t, errorPath);
	assert.equal(readFileSync(errorPath as string, "utf8"), `ERR-${"错".repeat(10000)}-ENDERR`);
	assert.deepEqual(readLog(fake.callLog), ["structured", "errBig"]);
});

test("save failure degrades to a notice without replaying the tool call", async (t) => {
	const dir = tempDir();
	const script = join(dir, "fake-server.mjs");
	writeFileSync(script, FAKE_SERVER_SOURCE);
	const fake = makeServer(dir, "fake", script);
	const pool = setupPool(t, dir, [fake.def]);

	const result = await executeMcpTool(
		pool,
		EMPTY_LOADED,
		{ action: "call", server: "fake", tool: "big", args: {} },
		{
			saveOutput: async () => {
				throw new Error("disk full");
			},
		},
	);
	const text = textOf(result);
	assert.ok(Buffer.byteLength(text, "utf8") <= 20 * 1024);
	assert.ok(text.includes("chars truncated"));
	assert.ok(text.includes("[Full output could not be saved: disk full]"));
	assert.equal(result.isError, undefined);
	assert.equal(result.details.truncated, true);
	assert.equal(result.details.saved, false);
	assert.ok(!JSON.stringify(result.details).includes("disk full"));
	assert.deepEqual(readLog(fake.callLog), ["big"], "a failed temp write must not replay the call");
});

test("tools and describe truncate large default outputs and save their full text", async (t) => {
	const dir = tempDir();
	const script = join(dir, "fake-server.mjs");
	writeFileSync(script, FAKE_SERVER_SOURCE);
	const fake = makeServer(dir, "fake", script);
	const many = makeServer(dir, "many", script, "many");
	const pool = setupPool(t, dir, [fake.def, many.def]);

	const manyResult = await executeMcpTool(pool, EMPTY_LOADED, { action: "tools", server: "many" });
	const manyText = textOf(manyResult);
	assert.ok(Buffer.byteLength(manyText, "utf8") <= 20 * 1024);
	assert.ok(manyText.includes("chars truncated"));
	assert.equal(manyResult.details.truncated, true);
	assert.equal(manyResult.details.tools, 240);
	assert.equal(Array.isArray(manyResult.details.tools), false);
	const manyPath = savedPath(manyResult);
	assert.equal(typeof manyPath, "string");
	trackOutput(t, manyPath);
	const manyFull = readFileSync(manyPath as string, "utf8");
	assert.ok(Buffer.byteLength(manyFull, "utf8") > 20 * 1024);
	assert.ok(manyFull.includes("- tool239(id: string): Description for tool 239"));
	assert.equal(JSON.stringify(manyResult.details).includes("Description for tool"), false);
	assert.equal(readLog(fake.startLog).length, 0, "listing one server does not start another");

	const describeResult = await executeMcpTool(pool, EMPTY_LOADED, {
		action: "describe",
		server: "fake",
		tool: "hugeSchema",
	});
	const describeText = textOf(describeResult);
	assert.ok(Buffer.byteLength(describeText, "utf8") <= 20 * 1024);
	assert.ok(describeText.includes("chars truncated"));
	assert.equal(describeResult.details.truncated, true);
	const describePath = savedPath(describeResult);
	assert.equal(typeof describePath, "string");
	trackOutput(t, describePath);
	const describeFull = readFileSync(describePath as string, "utf8");
	assert.ok(Buffer.byteLength(describeFull, "utf8") > 20 * 1024);
	assert.ok(describeFull.includes('"param0"'));
	assert.ok(describeFull.includes('"param69"'));
	assert.equal(JSON.stringify(describeResult.details).includes("Detailed schema text"), false);
	assert.deepEqual(readLog(fake.callLog), [], "describe never calls the tool");
});

test("truncated list details use concise counts instead of full descriptions and errors", async (t) => {
	const dir = tempDir();
	const script = join(dir, "fake-server.mjs");
	writeFileSync(script, FAKE_SERVER_SOURCE);
	const fake = makeServer(dir, "fake", script);
	fake.def.config.description = "D".repeat(500);
	const pool = setupPool(t, dir, [fake.def]);
	const loaded: LoadedConfig = {
		servers: [fake.def],
		errors: [`E${"e".repeat(500)}`],
		notes: [`N${"n".repeat(200)}`],
	};

	const result = await executeMcpTool(pool, loaded, { action: "list" }, { maxTextBytes: 320 });
	const text = textOf(result);
	assert.ok(Buffer.byteLength(text, "utf8") <= 320);
	assert.equal(result.details.truncated, true);
	assert.equal(result.details.servers, 1);
	assert.equal(Array.isArray(result.details.servers), false);
	assert.equal(JSON.stringify(result.details).includes("D".repeat(50)), false);
	assert.equal(JSON.stringify(result.details).includes("E".repeat(50)), false);
	const fullOutputPath = savedPath(result);
	trackOutput(t, fullOutputPath);
	const fullText = readFileSync(fullOutputPath as string, "utf8");
	assert.ok(fullText.includes("D".repeat(500)));
	assert.ok(fullText.includes(`E${"e".repeat(500)}`));
	assert.equal(existsSync(fake.startLog), false, "list starts nothing");
});
