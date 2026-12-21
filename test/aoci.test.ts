import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { McpServerPool } from "../src/pool.ts";

const AOCI_COMMAND = process.env.MCP_LAZY_TEST_AOCI_BIN ?? "";
const AOCI_REPO = process.env.MCP_LAZY_TEST_REPO ?? "";
const AOCI_STATE = AOCI_REPO ? `${AOCI_REPO}/.aoci` : "";

const skipReason =
	AOCI_COMMAND && AOCI_REPO && existsSync(AOCI_COMMAND) && existsSync(AOCI_STATE)
		? false
		: "set MCP_LAZY_TEST_REPO (repo with .aoci) and MCP_LAZY_TEST_AOCI_BIN (aoci binary path) to run";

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
