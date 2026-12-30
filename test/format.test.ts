import assert from "node:assert/strict";
import { test } from "node:test";
import {
	TOOL_DESCRIPTION,
	recordedSummary,
	firstLine,
	formatCompactSignature,
	formatToolDescription,
	formatTools,
} from "../src/format.ts";
import type { McpTool } from "../src/types.ts";

test("rendering legacy records keeps known failures and never infers missing outcomes", () => {
	assert.equal(recordedSummary({ isError: true, truncated: true, fullOutputPath: "private" }, false), "error · truncated");
	assert.equal(recordedSummary(undefined, true), "error");
	assert.equal(recordedSummary({ outcome: "ok", truncated: "false" }, false), "unknown");
	assert.equal(recordedSummary({ version: 1, outcome: "cancelled" }, true, 0), "cancelled · 0 ms");
});

test("formatCompactSignature renders required, optional and typed parameters", () => {
	const schema = {
		type: "object",
		properties: {
			text: { type: "string" },
			limit: { type: "integer" },
			tags: { type: "array", items: { type: "string" } },
			mode: { enum: ["fast", "slow"] },
		},
		required: ["text"],
	};
	assert.equal(
		formatCompactSignature(schema),
		'(text: string, limit?: integer, tags?: string[], mode?: "fast"|"slow")',
	);
	assert.equal(
		formatCompactSignature({
			type: "object",
			properties: {
				value: { anyOf: [{ type: "string" }, { type: "number" }] },
				nullable: { type: ["string", "null"] },
			},
		}),
		'(value?: string|number, nullable?: string|null)',
	);
	assert.equal(formatCompactSignature({ type: "object", properties: { fixed: { const: "v1" } }, required: ["fixed"] }), '(fixed: "v1")');
	const many = {
		type: "object",
		properties: Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`p${index}`, { type: "number" }])),
	};
	assert.equal(formatCompactSignature(many), "(p0?: number, p1?: number, p2?: number, p3?: number, p4?: number, p5?: number, … +2 more)");
});

test("formatCompactSignature handles missing, empty and non-object schemas", () => {
	assert.equal(formatCompactSignature(undefined), "()");
	assert.equal(formatCompactSignature({ type: "object" }), "()");
	assert.equal(formatCompactSignature({ type: "object", properties: {} }), "()");
	assert.equal(formatCompactSignature({ type: "string" }), "()");
	assert.equal(formatCompactSignature("not a schema"), "()");
});

test("formatCompactSignature caps nested anyOf and oneOf depth", () => {
	for (const key of ["anyOf", "oneOf"] as const) {
		let nested: unknown = { const: "deep-value" };
		for (let depth = 0; depth < 50; depth++) nested = { [key]: [{ type: "string" }, nested] };
		const signature = formatCompactSignature({
			type: "object",
			properties: { value: nested },
			required: ["value"],
		});
		assert.ok(Array.from(signature).length <= 120);
		assert.ok(signature.includes("any"), `${key}: ${signature}`);
		assert.equal(signature.includes("deep-value"), false, key);
	}
});

test("formatCompactSignature quotes unusual names and bounds long signatures on code points", () => {
	assert.equal(
		formatCompactSignature({ type: "object", properties: { "bad name": { type: "string" } }, required: ["bad name"] }),
		'("bad name": string)',
	);
	const schema = { type: "object", properties: { "🙂param": { type: "string" } }, required: ["🙂param"] };
	const short = formatCompactSignature(schema, 8);
	assert.equal(Array.from(short).length <= 8, true);
	assert.ok(short.endsWith("…"));
	assert.equal(short.includes("\uFFFD"), false);
});

test("firstLine keeps only the first non-empty line and truncates Unicode safely", () => {
	assert.equal(firstLine("Echo text\nsecond line"), "Echo text");
	assert.equal(firstLine("  \n\n  indented  \nrest"), "indented");
	assert.equal(firstLine(undefined), "");
	const long = "🙂".repeat(130);
	const line = firstLine(long);
	assert.equal(Array.from(line).length, 120);
	assert.ok(line.endsWith("…"));
	assert.equal(line.includes("\uFFFD"), false);
});

test("formatTools shows compact signatures and first-line descriptions", () => {
	const tools: McpTool[] = [
		{
			name: "echo",
			description: "Echo text\nsecond line",
			inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
		},
		{ name: "ping", description: "Ping\nmore" },
	];
	const text = formatTools("fake", tools);
	assert.match(text, /MCP server "fake" exposes 2 tools:/);
	assert.ok(text.includes("- echo(text: string): Echo text"));
	assert.equal(text.includes("second line"), false);
	assert.ok(text.includes("- ping(): Ping"));
	assert.equal(formatTools("fake", []), 'MCP server "fake" exposes no tools.');
});

test("formatToolDescription shows the full description, annotations and inputSchema", () => {
	const tool: McpTool = {
		name: "search",
		description: "First line\nFull second line",
		inputSchema: {
			type: "object",
			properties: {
				query: { type: "string", description: "Search query details" },
			},
			required: ["query"],
			additionalProperties: false,
		},
		annotations: { readOnlyHint: true },
	};
	const text = formatToolDescription("docs", tool);
	assert.ok(text.includes('MCP tool "search" on server "docs":'));
	assert.ok(text.includes("signature: search(query: string)"));
	assert.ok(text.includes("First line\nFull second line"));
	assert.ok(text.includes('"description": "Search query details"'));
	assert.ok(text.includes('"additionalProperties": false'));
	assert.ok(text.includes('"readOnlyHint": true'));
	assert.ok(text.includes("inputSchema:"));
	assert.ok(text.includes('"query"'));

	const noSchema = formatToolDescription("docs", { name: "bare" });
	assert.ok(noSchema.includes("inputSchema:\n(none provided)"));
});

test("the static declaration documents discovery and limits without adding project data", () => {
	assert.match(TOOL_DESCRIPTION, /describe: inputSchema/);
	assert.match(TOOL_DESCRIPTION, /20 KiB.*temp file/);
	assert.ok(TOOL_DESCRIPTION.length < 300);
});
