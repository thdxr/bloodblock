// Generates extension/icons/icon{16,48,128}.png with zero external dependencies.
// Draws a dark rounded tile, a crimson blood droplet, and a crisp prohibition slash.
import { deflateSync } from "node:zlib";
import { writeFileSync, mkdirSync } from "node:fs";

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const t = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function encodePng(size, rgba) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

function inRoundedRect(x, y, r) {
  const ax = Math.abs(x - 0.5);
  const ay = Math.abs(y - 0.5);
  const b = 0.5 - r;
  const dx = Math.max(ax - b, 0);
  const dy = Math.max(ay - b, 0);
  return dx * dx + dy * dy <= r * r;
}

function inDroplet(x, y) {
  // Tip at (0.5, 0.16), bulb centered at (0.5, 0.61) with radius 0.23
  const cx = 0.5, cy = 0.61, rad = 0.22;
  const dx = x - cx, dy = y - cy;
  if (dx * dx + dy * dy <= rad * rad) return true;
  if (y >= 0.17 && y <= cy) {
    const t = (y - 0.17) / (cy - 0.17);
    const halfW = rad * Math.pow(t, 0.88);
    return Math.abs(dx) <= halfW;
  }
  return false;
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const vx = x2 - x1, vy = y2 - y1;
  const wx = px - x1, wy = py - y1;
  const t = Math.max(0, Math.min(1, (wx * vx + wy * vy) / (vx * vx + vy * vy)));
  const dx = px - (x1 + t * vx), dy = py - (y1 + t * vy);
  return Math.hypot(dx, dy);
}

function render(size) {
  const ss = 4; // 4x4 supersampling
  const out = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = (px + (sx + 0.5) / ss) / size;
          const y = (py + (sy + 0.5) / ss) / size;
          if (!inRoundedRect(x, y, 0.22)) continue;
          let sr = 12, sg = 12, sb = 15;
          // Subtle outer ring
          const dCenter = Math.hypot(x - 0.5, y - 0.5);
          if (inDroplet(x, y)) {
            sr = 220; sg = 38; sb = 38;
          }
          // Prohibition ring + slash
          const dSlash = distToSegment(x, y, 0.24, 0.24, 0.76, 0.76);
          if (dSlash < 0.085 && dSlash >= 0.048) {
            sr = 12; sg = 12; sb = 15;
          } else if (dSlash < 0.048) {
            sr = 244; sg = 244; sb = 245;
          } else if (Math.abs(dCenter - 0.37) < 0.038) {
            sr = 244; sg = 244; sb = 245;
          }
          r += sr; g += sg; b += sb; a += 255;
        }
      }
      const n = ss * ss;
      const idx = (py * size + px) * 4;
      out[idx] = Math.round(r / n);
      out[idx + 1] = Math.round(g / n);
      out[idx + 2] = Math.round(b / n);
      out[idx + 3] = Math.round(a / n);
    }
  }
  return encodePng(size, out);
}

mkdirSync("extension/icons", { recursive: true });
for (const size of [16, 48, 128]) {
  writeFileSync(`extension/icons/icon${size}.png`, render(size));
}
console.log("generated extension/icons/icon{16,48,128}.png");
