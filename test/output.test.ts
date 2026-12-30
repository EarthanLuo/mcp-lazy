import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { test } from "node:test";
import {
	limitText,
	sanitizeText,
	saveFullOutput,
	truncateChars,
	truncateMiddleText,
} from "../src/output.ts";

function hasLoneSurrogate(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = text.charCodeAt(i + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
			i++;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return true;
		}
	}
	return false;
}

function samePath(a: string, b: string): boolean {
	const left = resolve(a);
	const right = resolve(b);
	return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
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

test("sanitizes terminal controls and does not expose save failures", async () => {
	assert.equal(sanitizeText("a\x1b]0;title\x07b\x1b[31mc\t\n\u202ed"), "abc \nd");
	const result = await limitText("x".repeat(500), { maxBytes: 300, saveOutput: async () => { throw new Error("secret path /private"); } });
	assert.equal(result.saveError, "unable to save output");
	assert.ok(!result.text.includes("secret"));
});

test("truncateMiddleText leaves text within the budget unchanged", () => {
	const text = "abc";
	const result = truncateMiddleText(text, 3);
	assert.equal(result.truncated, false);
	assert.equal(result.content, text);
	assert.equal(result.totalBytes, 3);
	assert.equal(result.totalLines, 1);
	assert.equal(result.removedBytes, 0);
	assert.equal(result.removedChars, 0);
});

test("truncateMiddleText keeps head, tail and marker within maxBytes", () => {
	const text = `START-${"x".repeat(100)}-END`;
	const result = truncateMiddleText(text, 40);
	assert.equal(result.truncated, true);
	assert.equal(result.totalBytes, Buffer.byteLength(text, "utf8"));
	assert.ok(Buffer.byteLength(result.content, "utf8") <= 40);
	assert.equal(result.removedBytes, result.totalBytes - result.headBytes - result.tailBytes);
	assert.equal(result.removedChars, result.removedBytes);
	assert.ok(result.content.startsWith("START-"));
	assert.ok(result.content.endsWith("-END"));
	assert.match(result.content, /…\d+ chars truncated…/);
	assert.ok(result.content.includes(`…${result.removedChars} chars truncated…`));
});

test("truncateMiddleText stays UTF-8 and surrogate-pair safe on unusual byte budgets", () => {
	const text = `前${"🙂".repeat(20)}后`;
	for (const maxBytes of [0, 1, 3, 4, 7, 15, 21, 39]) {
		const result = truncateMiddleText(text, maxBytes);
		assert.equal(result.truncated, true);
		assert.ok(
			Buffer.byteLength(result.content, "utf8") <= maxBytes,
			`content exceeds budget ${maxBytes}: ${Buffer.byteLength(result.content, "utf8")}`,
		);
		assert.equal(result.content.includes("\uFFFD"), false, `replacement char for budget ${maxBytes}`);
		assert.equal(hasLoneSurrogate(result.content), false, `lone surrogate for budget ${maxBytes}`);
	}
	const result = truncateMiddleText(text, 39);
	assert.ok(Buffer.byteLength(result.content, "utf8") <= 39);
	assert.ok(result.content.startsWith("前🙂"));
	assert.ok(result.content.endsWith("🙂后"));
	assert.equal(result.removedChars, 18);
	assert.ok(result.content.includes("…18 chars truncated…"));
	const tiny = truncateMiddleText(text, 15);
	assert.ok(Buffer.byteLength(tiny.content, "utf8") <= 15);
	assert.ok(tiny.content.startsWith("前"));
	assert.ok(tiny.content.endsWith("…"));
});

test("truncateChars never splits surrogate pairs", () => {
	const truncated = truncateChars("a🙂b", 2);
	assert.equal(truncated, "a…");
	assert.equal(hasLoneSurrogate(truncated), false);
	assert.equal(truncateChars("🙂🙂🙂", 2), "🙂…");
	assert.equal(truncateChars("", 10), "");
});

test("limitText saves the exact full text, including unicode, once and fits the budget", async () => {
	const text = `HEAD-${"汉字🙂".repeat(1000)}-TAIL`;
	let savedText: string | undefined;
	let saveCalls = 0;
	const limited = await limitText(text, {
		maxBytes: 200,
		saveOutput: async (value) => {
			saveCalls++;
			savedText = value;
			return "/tmp/example-output.txt";
		},
	});
	assert.equal(saveCalls, 1);
	assert.equal(savedText, text);
	assert.equal(limited.truncated, true);
	assert.equal(limited.fullOutputPath, "/tmp/example-output.txt");
	assert.equal(limited.saveError, undefined);
	assert.ok(Buffer.byteLength(limited.text, "utf8") <= 200);
	assert.match(limited.text, /^Warning: output truncated \(original \d+ bytes, 1 lines; showing head and tail\)\./);
	assert.ok(limited.text.includes("HEAD-"));
	assert.ok(limited.text.includes("-TAIL"));
	assert.ok(limited.text.includes("chars truncated"));
	assert.ok(limited.text.includes("[Full output: /tmp/example-output.txt]"));
	assert.equal(limited.text.includes("\uFFFD"), false);
	assert.equal(hasLoneSurrogate(limited.text), false);
});

test("limitText does not save or alter text within the budget", async () => {
	let called = false;
	const limited = await limitText("small", {
		maxBytes: 100,
		saveOutput: async () => {
			called = true;
			return "/tmp/unused";
		},
	});
	assert.equal(called, false);
	assert.equal(limited.truncated, false);
	assert.equal(limited.text, "small");
	assert.equal(limited.fullOutputPath, undefined);
});

test("limitText degrades when saving full output fails and still fits", async () => {
	const text = "x".repeat(1000);
	const limited = await limitText(text, {
		maxBytes: 500,
		saveOutput: async () => {
			throw new Error("disk full\nsecond line ignored");
		},
	});
	assert.equal(limited.truncated, true);
	assert.equal(limited.fullOutputPath, undefined);
	assert.equal(limited.saveError, "disk full");
	assert.ok(Buffer.byteLength(limited.text, "utf8") <= 500);
	assert.ok(limited.text.includes("[Full output could not be saved: disk full]"));
	assert.equal(limited.text.includes("second line ignored"), false);
});

test("limitText bounds a huge save error and degrades without a writer", async () => {
	const hugeError = await limitText("y".repeat(2000), {
		maxBytes: 1000,
		saveOutput: async () => {
			throw new Error("e".repeat(1000));
		},
	});
	assert.ok((hugeError.saveError ?? "").length <= 200);
	assert.ok(Buffer.byteLength(hugeError.text, "utf8") <= 1000);
	assert.ok(hugeError.text.includes("[Full output could not be saved: "));
	const noWriter = await limitText("z".repeat(1000), { maxBytes: 500 });
	assert.equal(noWriter.truncated, true);
	assert.equal(noWriter.fullOutputPath, undefined);
	assert.ok(Buffer.byteLength(noWriter.text, "utf8") <= 500);
	assert.ok(noWriter.text.includes("[Full output could not be saved: no temporary file writer available]"));
});

test("limitText final text always fits maxBytes including header, marker and footer", async () => {
	const text = `HEAD-${"汉字🙂".repeat(3000)}-TAIL`;
	const path = `/tmp/${"p".repeat(80)}/output.txt`;
	for (const maxBytes of [0, 1, 2, 3, 10, 20, 40, 64, 100, 200, 1000, 4000, 20480]) {
		const limited = await limitText(text, {
			maxBytes,
			saveOutput: async () => path,
		});
		assert.equal(limited.truncated, true);
		const actual = Buffer.byteLength(limited.text, "utf8");
		assert.ok(actual <= maxBytes, `maxBytes ${maxBytes} produced ${actual} bytes`);
		assert.equal(limited.text.includes("\uFFFD"), false);
		assert.equal(hasLoneSurrogate(limited.text), false);
	}
	const normal = await limitText(text, { maxBytes: 20480, saveOutput: async () => path });
	assert.ok(normal.text.includes("Warning: output truncated"));
	assert.ok(normal.text.includes("[Full output: "));
	assert.ok(normal.text.includes("chars truncated"));
	const tiny = await limitText("x".repeat(1000), { maxBytes: 10, saveOutput: async () => path });
	assert.ok(Buffer.byteLength(tiny.text, "utf8") <= 10);
	assert.ok(tiny.text.endsWith("…"));
});

test("saveFullOutput writes unique owner-only temp files", async () => {
	const text = `中文🙂\n${"x".repeat(5000)}`;
	const first = await saveFullOutput(text);
	const second = await saveFullOutput(text);
	try {
		assert.notEqual(first, second);
		assert.ok(existsSync(first));
		assert.equal(readFileSync(first, "utf8"), text);
		assert.equal(readFileSync(second, "utf8"), text);
		if (process.platform !== "win32") {
			assert.equal(statSync(first).mode & 0o777, 0o600);
		}
	} finally {
		removeGeneratedOutput(first);
		removeGeneratedOutput(second);
	}
});
