// Reject obvious type mismatches and oversized canvases before passing image bytes to Pi.
// This is a header check, not a decoder or a guarantee that the entire file is valid.
function fits(width: number, height: number): boolean {
	return width > 0 && height > 0 && width <= 8192 && height <= 8192 && width * height <= 16_000_000;
}

function jpeg(data: Buffer): boolean {
	if (data.readUInt16BE(0) !== 0xffd8) return false;
	let offset = 2;
	while (offset + 9 < data.length && data[offset] === 0xff) {
		const marker = data[offset + 1]!;
		if (marker === 0xff) { offset++; continue; }
		const size = data.readUInt16BE(offset + 2);
		if (size < 2 || offset + size + 2 > data.length) return false;
		if ([0xc0, 0xc1, 0xc2].includes(marker)) {
			return size >= 8 && fits(data.readUInt16BE(offset + 7), data.readUInt16BE(offset + 5));
		}
		offset += size + 2;
	}
	return false;
}

export function validImage(data: string, mime: string): boolean {
	if (data.length < 32 || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return false;
	const bytes = Buffer.from(data, "base64");
	const tag = (start: number, length: number) => bytes.toString("latin1", start, start + length);
	switch (mime) {
		case "image/png":
			return bytes.length >= 45 && tag(0, 8) === "\x89PNG\r\n\x1a\n" && tag(12, 4) === "IHDR" &&
				!bytes.includes("acTL") && fits(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
		case "image/jpeg": return jpeg(bytes);
		case "image/gif":
			return ["GIF87a", "GIF89a"].includes(tag(0, 6)) && !bytes.includes("NETSCAPE2.0") &&
				fits(bytes.readUInt16LE(6), bytes.readUInt16LE(8));
		case "image/webp": {
			if (bytes.length < 30 || tag(0, 4) !== "RIFF" || tag(8, 4) !== "WEBP") return false;
			switch (tag(12, 4)) {
				case "VP8X": return !(bytes[20]! & 2) && fits(1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3));
				case "VP8 ": return fits(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff);
				case "VP8L": return bytes[20] === 0x2f && fits(1 + (bytes.readUInt16LE(21) & 0x3fff), 1 + ((bytes.readUInt32LE(21) >>> 14) & 0x3fff));
			}
		}
	}
	return false;
}
