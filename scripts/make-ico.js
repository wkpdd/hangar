'use strict';

/**
 * Renders build/icon.svg to build/icon.ico using Electron as the renderer, so
 * the Windows build needs no image tooling — the same trick make-icon.js uses
 * for the .icns.
 *
 *   npm run icon:win
 *
 * Sizes up to 128 are written as 32-bit DIBs, which every reader back to XP
 * understands. The 256 entry is PNG-compressed, which is what Vista introduced
 * the size for and what decoders expect to find there — a 256 DIB is silently
 * skipped by GDI+.
 */

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const svgPath = path.join(root, 'build', 'icon.svg');
const outPath = path.join(root, 'build', 'icon.ico');

const SIZES = [16, 24, 32, 48, 64, 128, 256];
const RENDER_AT = 1024;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One ICO image entry: a BITMAPINFOHEADER whose height is doubled to account
 * for the AND mask, then bottom-up BGRA rows, then the mask itself. The alpha
 * channel does the real work, so the mask is left fully opaque.
 */
function dibFor(image, size) {
  const bgra = image.toBitmap(); // Electron hands back BGRA, top-down
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);          // biSize
  header.writeInt32LE(size, 4);         // biWidth
  header.writeInt32LE(size * 2, 8);     // biHeight — XOR + AND
  header.writeUInt16LE(1, 12);          // biPlanes
  header.writeUInt16LE(32, 14);         // biBitCount
  header.writeUInt32LE(0, 16);          // BI_RGB

  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    const src = y * size * 4;
    const dst = (size - 1 - y) * size * 4; // ICO rows run bottom-up
    bgra.copy(pixels, dst, src, src + size * 4);
  }

  const maskRow = Math.ceil(size / 32) * 4; // 1bpp, rows padded to 4 bytes
  const mask = Buffer.alloc(maskRow * size); // zeroed = "keep every pixel"

  return Buffer.concat([header, pixels, mask]);
}

function buildIco(entries) {
  const count = entries.length;
  const dir = Buffer.alloc(6 + count * 16);
  dir.writeUInt16LE(0, 0); // reserved
  dir.writeUInt16LE(1, 2); // 1 = icon
  dir.writeUInt16LE(count, 4);

  let offset = dir.length;
  entries.forEach((entry, i) => {
    const at = 6 + i * 16;
    // 256 is stored as 0 — the field is a single byte.
    dir.writeUInt8(entry.size === 256 ? 0 : entry.size, at);
    dir.writeUInt8(entry.size === 256 ? 0 : entry.size, at + 1);
    dir.writeUInt8(0, at + 2);  // palette colours
    dir.writeUInt8(0, at + 3);  // reserved
    dir.writeUInt16LE(1, at + 4);  // colour planes
    dir.writeUInt16LE(32, at + 6); // bits per pixel
    dir.writeUInt32LE(entry.data.length, at + 8);
    dir.writeUInt32LE(offset, at + 12);
    offset += entry.data.length;
  });

  return Buffer.concat([dir, ...entries.map((e) => e.data)]);
}

app.whenReady().then(async () => {
  const svg = fs.readFileSync(svgPath, 'utf8');

  const win = new BrowserWindow({
    width: RENDER_AT,
    height: RENDER_AT,
    show: false,
    transparent: true,
    frame: false,
    backgroundColor: '#00000000',
    webPreferences: { offscreen: true },
  });

  const html = `<html><body style="margin:0;background:transparent">
    <div id="art" style="width:${RENDER_AT}px;height:${RENDER_AT}px">${svg}</div>
  </body></html>`;
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await wait(900);

  const full = await win.webContents.capturePage({ x: 0, y: 0, width: RENDER_AT, height: RENDER_AT });

  const entries = SIZES.map((size) => {
    const scaled = full.resize({ width: size, height: size, quality: 'best' });
    return { size, data: size === 256 ? scaled.toPNG() : dibFor(scaled, size) };
  });

  fs.writeFileSync(outPath, buildIco(entries));
  console.log(`wrote ${outPath} — ${SIZES.join(', ')} px, ${fs.statSync(outPath).size} bytes`);
  app.quit();
}).catch((err) => {
  console.error(err);
  app.exit(1);
});
