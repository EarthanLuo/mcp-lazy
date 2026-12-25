import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Limit for text returned to the model, matching Pi's built-in MCP output limit (20 KB). */
export const MAX_MODEL_TEXT_BYTES = 20 * 1024;
/** Limit for `/mcp` command previews. */
export const MAX_COMMAND_PREVIEW_BYTES = 4000;
/** Maximum characters kept from an error message in notices/details. */
export const MAX_ERROR_DETAIL_CHARS = 200;

const TEMP_DIR_PREFIX = "pi-mcp-lazy-";
const TEMP_FILE_NAME = "output.txt";
const MARKER_FIXED_BYTES = Buffer.byteLength("… chars truncated…", "utf8");

export interface TruncateMiddleResult {
	content: string;
	truncated: boolean;
	totalBytes: number;
	totalLines: number;
	headBytes: number;
	tailBytes: number;
	removedBytes: number;
	removedChars: number;
}

export interface LimitTextOptions {
	maxBytes: number;
	/** Writes the full text and returns a path. Failures degrade to a notice instead of failing the result. */
	saveOutput?: (text: string) => Promise<string>;
}

export interface LimitedText {
	text: string;
	truncated: boolean;
	totalBytes: number;
	totalLines: number;
	fullOutputPath?: string;
	saveError?: string;
}

export function countTextLines(text: string): number {
	if (text.length === 0) return 0;
	let newlines = 0;
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 10) newlines++;
	}
	return text.endsWith("\n") ? newlines : newlines + 1;
}

/** Truncate to at most `maxChars` Unicode code points, never splitting a surrogate pair. */
export function truncateChars(text: string, maxChars: number): string {
	if (maxChars <= 0) return "";
	if (text.length <= maxChars) return text;
	if (maxChars === 1) return "…";
	const keep = maxChars - 1;
	let index = 0;
	let end = 0;
	let count = 0;
	while (index < text.length) {
		if (count === keep) return `${text.slice(0, end)}…`;
		const code = text.charCodeAt(index);
		const isPair =
			code >= 0xd800 &&
			code <= 0xdbff &&
			index + 1 < text.length &&
			text.charCodeAt(index + 1) >= 0xdc00 &&
			text.charCodeAt(index + 1) <= 0xdfff;
		index += isPair ? 2 : 1;
		end = index;
		count++;
	}
	return text;
}

export function sanitizeErrorText(error: unknown): string {
	const raw = error instanceof Error ? error.message : String(error);
	const newline = raw.search(/\r?\n/);
	const firstLine = (newline >= 0 ? raw.slice(0, newline) : raw).trim();
	return truncateChars(firstLine || "unknown error", MAX_ERROR_DETAIL_CHARS);
}

function isUtf8Boundary(buf: Buffer, index: number): boolean {
	return index >= buf.length || (buf[index]! & 0xc0) !== 0x80;
}

function countCodePoints(buf: Buffer, start: number, end: number): number {
	let count = 0;
	for (let i = start; i < end; i++) {
		if ((buf[i]! & 0xc0) !== 0x80) count++;
	}
	return count;
}

function utf8HeadEnd(buf: Buffer, maxBytes: number): number {
	let end = Math.min(Math.max(0, maxBytes), buf.length);
	while (end > 0 && !isUtf8Boundary(buf, end)) end--;
	return end;
}

function truncateBuffer(
	buf: Buffer,
	textLength: number,
	maxBytes: number,
	totalLines: number,
): TruncateMiddleResult {
	const totalBytes = buf.length;
	const budget = Math.max(0, Math.floor(maxBytes));
	if (totalBytes <= budget) {
		return {
			content: buf.toString("utf8"),
			truncated: false,
			totalBytes,
			totalLines,
			headBytes: totalBytes,
			tailBytes: 0,
			removedBytes: 0,
			removedChars: 0,
		};
	}

	const truncateToPrefix = (allowMarker: boolean): TruncateMiddleResult => {
		const markerBytes = allowMarker && budget >= 4 ? 3 : 0;
		const headEnd = utf8HeadEnd(buf, budget - markerBytes);
		const head = buf.subarray(0, headEnd).toString("utf8");
		const content = markerBytes > 0 ? `${head}…` : head;
		const removedChars = countCodePoints(buf, headEnd, buf.length);
		return {
			content,
			truncated: true,
			totalBytes,
			totalLines,
			headBytes: headEnd,
			tailBytes: 0,
			removedBytes: totalBytes - headEnd,
			removedChars,
		};
	};

	if (budget === 0) return truncateToPrefix(false);
	const markerReserve = MARKER_FIXED_BYTES + String(textLength).length;
	if (markerReserve >= budget) return truncateToPrefix(true);

	const bodyBudget = budget - markerReserve;
	const headBudget = Math.floor(bodyBudget / 2);
	const tailBudget = bodyBudget - headBudget;
	const headEnd = utf8HeadEnd(buf, headBudget);
	let tailStart = Math.max(headEnd, buf.length - tailBudget);
	while (tailStart < buf.length && !isUtf8Boundary(buf, tailStart)) tailStart++;

	const head = buf.subarray(0, headEnd).toString("utf8");
	const tail = buf.subarray(tailStart).toString("utf8");
	const removedChars = countCodePoints(buf, headEnd, tailStart);
	return {
		content: `${head}…${removedChars} chars truncated…${tail}`,
		truncated: true,
		totalBytes,
		totalLines,
		headBytes: headEnd,
		tailBytes: buf.length - tailStart,
		removedBytes: tailStart - headEnd,
		removedChars,
	};
}

/** Keep the head and tail of `text` within `maxBytes` UTF-8 bytes, including the middle marker. */
export function truncateMiddleText(text: string, maxBytes: number): TruncateMiddleResult {
	const buf = Buffer.from(text, "utf8");
	return truncateBuffer(buf, text.length, maxBytes, countTextLines(text));
}

/** Save full text in a private, uniquely named temp directory with owner-only permissions. */
export async function saveFullOutput(text: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), TEMP_DIR_PREFIX));
	try {
		await chmod(dir, 0o700);
	} catch {
		// chmod is not meaningful on every platform (for example Windows).
	}
	const filePath = join(dir, TEMP_FILE_NAME);
	await writeFile(filePath, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
	return filePath;
}

/** Limit text to `maxBytes` total UTF-8 bytes, including header, marker, footer and saved path. */
export async function limitText(text: string, options: LimitTextOptions): Promise<LimitedText> {
	const budget = Math.max(0, Math.floor(options.maxBytes));
	const buf = Buffer.from(text, "utf8");
	const totalBytes = buf.length;
	const totalLines = countTextLines(text);
	if (totalBytes <= budget) {
		return { text, truncated: false, totalBytes, totalLines };
	}

	let fullOutputPath: string | undefined;
	let saveError: string | undefined;
	if (options.saveOutput) {
		try {
			fullOutputPath = await options.saveOutput(text);
		} catch (error) {
			saveError = sanitizeErrorText(error);
		}
	} else {
		saveError = "no temporary file writer available";
	}

	const header = `Warning: output truncated (original ${totalBytes} bytes, ${totalLines} lines; showing head and tail).`;
	const footer = fullOutputPath
		? `[Full output: ${fullOutputPath}]`
		: `[Full output could not be saved: ${saveError ?? "unknown error"}]`;
	const overhead = Buffer.byteLength(header, "utf8") + 4 + Buffer.byteLength(footer, "utf8");
	const limited =
		overhead < budget
			? `${header}\n\n${truncateBuffer(buf, text.length, budget - overhead, totalLines).content}\n\n${footer}`
			: truncateBuffer(buf, text.length, budget, totalLines).content;

	return {
		text: limited,
		truncated: true,
		totalBytes,
		totalLines,
		...(fullOutputPath ? { fullOutputPath } : {}),
		...(saveError ? { saveError } : {}),
	};
}
