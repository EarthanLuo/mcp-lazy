import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { McpServerPool } from "../src/pool.ts";

const AOCI_COMMAND = "C:/Users/<user>/.local/bin/aoci.exe";
const AOCI_REPO = "D:/path/to/AMS";
const AOCI_STATE = "D:/path/to/AMS/.aoci";

const skipReason =
	existsSync(AOCI_COMMAND) && existsSync(AOCI_STATE) ? false : `needs ${AOCI_COMMAND} and ${AOCI_STATE}`;

test("the real aoci MCP server lazy-starts and answers a tool call", { skip: skipReason }, async () => {
	const pool = new McpServerPool(AOCI_REPO);
	pool.setServers([
		{
			name: "aoci",
			config: { command: AOCI_COMMAND, args: ["--repo", AOCI_REPO, "mcp"], timeout: 30 },
			source: "test",
			scope: "project",
		},
	]);
	try {
		const before = pool.list();
		assert.equal(before.length, 1);
		assert.equal(before[0]!.state, "stopped");

		const tools = await pool.listTools("aoci");
		const names = tools.map((tool) => tool.name);
		assert.ok(names.includes("aoci_rules"), `aoci_rules missing from: ${names.join(", ")}`);
		assert.ok(names.includes("aoci_overview"), `aoci_overview missing from: ${names.join(", ")}`);
		assert.equal(pool.list()[0]!.state, "running");

		const result = await pool.callTool("aoci", "aoci_rules", {});
		const text = (result.content ?? [])
			.filter((block) => block.type === "text")
			.map((block) => String(block.text ?? ""))
			.join("\n")
			.trim();
		assert.ok(text.length > 0, "aoci_rules returned no text");
	} finally {
		await pool.closeAll();
	}
});
