// Render a crop of the actual xterm viewport, not reconstructed UI text.
import { createRequire } from "node:module";

const require = createRequire(new URL("./.tools/package.json", import.meta.url));
const background = "#15171c";
const foreground = "#d8dee9";
const ansi = ["#2e3436", "#cc0000", "#4e9a06", "#c4a000", "#3465a4", "#75507b", "#06989a", "#d3d7cf",
  "#555753", "#ef2929", "#8ae234", "#fce94f", "#729fcf", "#ad7fa8", "#34e2e2", "#eeeeec"];
const cube = [0, 95, 135, 175, 215, 255];

function color(cell, channel, fallback) {
  if (cell[`is${channel}Default`]()) return fallback;
  const n = cell[`get${channel}Color`]();
  if (cell[`is${channel}RGB`]()) return `#${n.toString(16).padStart(6, "0")}`;
  if (n < 16) return ansi[n];
  if (n >= 232) {
    const grey = 8 + 10 * (n - 232);
    return `rgb(${grey},${grey},${grey})`;
  }
  const k = n - 16;
  return `rgb(${cube[Math.floor(k / 36)]},${cube[Math.floor(k / 6) % 6]},${cube[k % 6]})`;
}

export function viewport(term) {
  const { active } = term.buffer;
  return Array.from({ length: term.rows }, (_, i) => active.getLine(active.viewportY + i));
}

export function capture(term, first, last) {
  const rows = viewport(term);
  const text = rows.map(row => row?.translateToString(true) ?? "");
  const end = text.findLastIndex(line => line.includes(last));
  const start = text.findLastIndex((line, i) => i <= end && line.includes(first));
  if (start < 0 || end < start) throw new Error(`Missing screenshot anchors: ${first}, ${last}`);
  // Fail rather than redact or paint over actual cells. The anchors should exclude
  // the surrounding Pi header/footer and all filesystem paths from the crop.
  const crop = text.slice(start, end + 1).join("\n");
  if (/(?:[a-z]:[\\/]|file:\/\/|\\\\|(?:^|\s)\/(?:Users|home|tmp)\/|\.pi-smoke-)/im.test(crop)) {
    throw new Error("Screenshot crop contains a filesystem path");
  }

  const { createCanvas, GlobalFonts } = require("@napi-rs/canvas");
  const family = ["Cascadia Mono", "Consolas", "Courier New"].find(name => GlobalFonts.has(name));
  if (!family) throw new Error("Capture requires Cascadia Mono, Consolas, or Courier New");
  const font = `16px "${family}"`;
  const measure = createCanvas(1, 1).getContext("2d");
  measure.font = font;
  const width = Math.ceil(measure.measureText("M").width);
  const height = 23, padding = 16, scale = 2;
  const canvas = createCanvas((term.cols * width + 2 * padding) * scale, ((end - start + 1) * height + 2 * padding) * scale);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.scale(scale, scale);
  ctx.textBaseline = "alphabetic";

  for (let row = start; row <= end; row++) {
    for (let col = 0; col < term.cols; col++) {
      const cell = rows[row]?.getCell(col);
      if (!cell?.getWidth()) continue;
      let fg = color(cell, "Fg", foreground);
      let bg = color(cell, "Bg", background);
      if (cell.isInverse()) [fg, bg] = [bg, fg];
      const x = padding + col * width, y = padding + (row - start) * height;
      const span = cell.getWidth() * width;
      ctx.fillStyle = bg;
      ctx.fillRect(x, y, span, height);
      if (cell.isInvisible() || !cell.getChars()) continue;
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, span, height);
      ctx.clip();
      ctx.globalAlpha = cell.isDim() ? 0.6 : 1;
      ctx.fillStyle = fg;
      ctx.font = `${cell.isItalic() ? "italic " : ""}${cell.isBold() ? "bold " : ""}${font}`;
      ctx.fillText(cell.getChars(), x, y + 17);
      if (cell.isUnderline()) ctx.fillRect(x, y + 19, span, 1);
      if (cell.isStrikethrough()) ctx.fillRect(x, y + 11, span, 1);
      ctx.restore();
    }
  }
  return canvas.toBuffer("image/png");
}
