import { limitText, sanitizeText, type LimitedText, type LimitTextOptions } from "./output.ts";
import type { McpCallToolResult } from "./types.ts";
import { validImage } from "./images.ts";

export type PiContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
export type Outcome = "ok" | "error" | "unknown" | "cancelled";

const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

function structuredText(value: unknown): string | undefined {
	try {
		// Preserve application fields such as `data` and every row. The text budget applies later.
		return JSON.stringify(value, function (key, item) {
			if (key === "_meta" || (key === "blob" && this.mimeType) ||
				(key === "data" && (this.type === "image" || this.type === "audio"))) return undefined;
			return typeof item === "string" ? sanitizeText(item) : item;
		});
	} catch {
		return undefined;
	}
}

export function normalizeCall(result: McpCallToolResult, target: string): {
	content: PiContent[]; outcome: Outcome; omittedImages: number;
} {
	const content: PiContent[] = [];
	let omittedImages = 0;
	let unsupported = 0;
	let imageBytes = 0;
	let imageCount = 0;
	const addImage = (data: unknown, mime: unknown) => {
		if (typeof data !== "string" || typeof mime !== "string" || imageCount >= MAX_IMAGES ||
			data.length > MAX_IMAGE_BYTES - imageBytes || !validImage(data, mime)) {
			omittedImages++;
			return;
		}
		imageCount++;
		imageBytes += data.length;
		content.push({ type: "image", data, mimeType: mime });
	};
	const addText = (value: unknown) => {
		if (typeof value !== "string") return;
		const text = sanitizeText(value);
		if (text.trim()) content.push({ type: "text", text });
	};
	for (const block of result.content ?? []) {
		if (!block || typeof block !== "object") { unsupported++; continue; }
		if (block.type === "text") addText(block.text);
		else if (block.type === "image") addImage(block.data, block.mimeType);
		else if (block.type === "resource" && block.resource && typeof block.resource === "object") {
			const resource = block.resource as Record<string, unknown>;
			if (typeof resource.text === "string") addText(resource.text);
			else if (typeof resource.mimeType === "string" && resource.mimeType.startsWith("image/")) addImage(resource.blob, resource.mimeType);
			else unsupported++;
		} else unsupported++;
	}
	if (!content.length && result.structuredContent !== null && typeof result.structuredContent === "object") {
		addText(structuredText(result.structuredContent));
	}
	const hasContent = content.length > 0;
	if (omittedImages) addText(`[${omittedImages} image(s) omitted]`);
	if (unsupported) addText(`[${unsupported} unsupported content block(s) omitted]`);
	const malformed = result.isError !== undefined && typeof result.isError !== "boolean";
	if (result.isError === true && !hasContent) addText(`MCP tool "${target}" reported an error with no message.`);
	else if (malformed || !hasContent) addText("No reliable result. Remote outcome unknown; do not retry automatically.");
	return { content, outcome: result.isError === true ? "error" : hasContent && !malformed ? "ok" : "unknown", omittedImages };
}

/** Apply one budget and at most one save. Coalesce text fragments so they don't each cost a provider block. */
export async function limitContent(content: PiContent[], options: LimitTextOptions & { preview?: boolean }): Promise<{ content: PiContent[]; limited: LimitedText }> {
	const safe: PiContent[] = [];
	let text: string[] = [];
	function flush() {
		if (text.length) safe.push({ type: "text", text: sanitizeText(text.join("\n")) });
		text = [];
	}
	for (const item of content) {
		if (item.type === "text") text.push(item.text);
		else if (options.preview) text.push(`[image ${item.mimeType}]`);
		else { flush(); safe.push(item); }
	}
	flush();
	const combined = safe.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
	const images = content.flatMap((item, i) => item.type === "image" ? [`${item.mimeType} at block ${i + 1}`] : []);
	const limited = await limitText(combined, { ...options, imageSummary: images.join(", ") });
	if (!limited.truncated) return { content: safe, limited };
	return { content: [{ type: "text", text: limited.text }, ...safe.filter((item) => item.type === "image")], limited };
}
