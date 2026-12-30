import assert from "node:assert/strict";
import { test } from "node:test";
import { limitContent, normalizeCall } from "../src/content.ts";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("normalizes text, resources, images and rejects unsafe data", () => {
	const result = normalizeCall({ content: [
		{ type: "text", text: "hello\x1b[31m!\x1b[0m" },
		{ type: "resource", resource: { mimeType: "text/plain", text: "resource" } },
		{ type: "resource", resource: { mimeType: "image/png", blob: PNG } },
		{ type: "image", mimeType: "image/png", data: "QUJD\x1b" },
		{ type: "audio", data: "SECRET" },
	] }, "server/tool");
	assert.equal(result.outcome, "ok");
	assert.equal(result.omittedImages, 1);
	assert.deepEqual(result.content.slice(0, 3), [
		{ type: "text", text: "hello!" }, { type: "text", text: "resource" },
		{ type: "image", data: PNG, mimeType: "image/png" },
	]);
	assert.ok(!JSON.stringify(result).includes("SECRET"));
});

test("bounds images and handles empty outcomes without inventing an empty error", () => {
	const image = { type: "image", mimeType: "image/png", data: PNG };
	const result = normalizeCall({ content: Array(5).fill(image), isError: true }, "x");
	assert.equal(result.outcome, "error");
	assert.equal(result.omittedImages, 1);
	assert.equal(result.content.filter((item) => item.type === "image").length, 4);
	assert.ok(!JSON.stringify(result).includes("no message"));
	assert.match(JSON.stringify(normalizeCall({ isError: true }, "x")), /reported an error with no message/);
	assert.equal(normalizeCall({}, "x").outcome, "unknown");
	assert.equal(normalizeCall({ structuredContent: null }, "x").outcome, "unknown");
	assert.equal(normalizeCall({ structuredContent: "" }, "x").outcome, "unknown");
	assert.equal(normalizeCall({ content: [{ ...image, data: "bad\n" }], isError: true }, "x").omittedImages, 1);
});

test("structured fallback omits metadata and binary fields", () => {
	const result = normalizeCall({ content: [{ type: "unknown", data: "hidden" }], structuredContent: { answer: 42, _meta: { secret: "hidden" }, data: [1, 2], image: { type: "image", data: "binary" } } }, "x");
	assert.equal(result.outcome, "ok");
	assert.deepEqual(result.content[0], { type: "text", text: '{"answer":42,"data":[1,2],"image":{"type":"image"}}' });
	assert.ok(!JSON.stringify(result).includes("hidden"));
});

test("bad blocks do not hide error text; fake, mismatched and oversized images cannot imply success", () => {
	const mixed = normalizeCall({ isError: true, content: [null!, { type: "text", text: "still here" }] }, "x");
	assert.equal(mixed.outcome, "error");
	assert.match(JSON.stringify(mixed), /still here/);
	const giant = Buffer.from(PNG, "base64");
	giant.writeUInt32BE(50_000, 16);
	for (const data of ["QUJD", giant.toString("base64"), "A".repeat(4 * 1024 * 1024 + 4)]) {
		const result = normalizeCall({ content: [{ type: "image", data, mimeType: "image/png" }] }, "x");
		assert.equal(result.outcome, "unknown");
		assert.equal(result.omittedImages, 1);
	}
	const bad = normalizeCall({ isError: true, content: [{ type: "image", data: PNG, mimeType: "image/jpeg" }] }, "x");
	assert.match(JSON.stringify(bad), /reported an error with no message/);
});

test("trimming multi-block results keeps image positions visible in both previews", async () => {
	for (const preview of [true, false]) {
		const text = { type: "text" as const, text: "abc".repeat(800) };
		const result = await limitContent([text, { type: "image", data: PNG, mimeType: "image/png" }, text], { maxBytes: 400, preview });
		assert.match(result.limited.text, /image\/png at block 2/);
		assert.ok(Buffer.byteLength(result.limited.text) <= 400);
		assert.ok(!result.limited.text.includes(PNG));
	}
});

test("limits a single combined budget and saves text only once", async () => {
	let saved = "";
	let calls = 0;
	const image = { type: "image" as const, mimeType: "image/png", data: "QUJD" };
	const result = await limitContent([{ type: "text", text: "🙂".repeat(100) }, image, { type: "text", text: "tail" }], {
		maxBytes: 60, saveOutput: async (text) => { calls++; saved = text; return "/tmp/output"; },
	});
	assert.equal(calls, 1);
	assert.ok(saved.endsWith("\ntail"));
	assert.ok(!saved.includes("QUJD"));
	assert.ok(Buffer.byteLength(result.limited.text) <= 60);
	assert.deepEqual(result.content[1], image);
	const preview = await limitContent([image], { maxBytes: 100, preview: true });
	assert.deepEqual(preview.content, [{ type: "text", text: "[image image/png]" }]);
});
