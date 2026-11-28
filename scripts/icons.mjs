// Regenerates the app icons in src-tauri/icons from the brand SVGs.
//
//   node scripts/icons.mjs
//
// - assets/brand/peafowl.svg: the full logo, used for every size above 32 px.
// - assets/brand/peafowl-mark.svg: the simplified mark for 32 px and below
//   (taskbar, title bars, file lists), where the full logo turns to mush.
// - assets/brand/peafowl-app-icon.svg: the logo on a rounded tile, used for
//   the macOS icon (macOS icons are expected to be tiles).
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const brand = join(root, "assets", "brand");
const icons = join(root, "src-tauri", "icons");
const tmp = mkdtempSync(join(tmpdir(), "peafowl-icons-"));

function tauriIcon(input, output, sizes) {
  const args = ["tauri", "icon", input, "-o", output, ...(sizes ? ["-p", sizes.join(",")] : [])];
  execFileSync("pnpm", args, { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
}

/** An .ico holding PNG images (supported since Windows Vista). */
function writeIco(path, images) {
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach(({ size, data }, i) => {
    const at = 6 + 16 * i;
    header.writeUInt8(size >= 256 ? 0 : size, at);
    header.writeUInt8(size >= 256 ? 0 : size, at + 1);
    header.writeUInt8(0, at + 2);
    header.writeUInt8(0, at + 3);
    header.writeUInt16LE(1, at + 4);
    header.writeUInt16LE(32, at + 6);
    header.writeUInt32LE(data.length, at + 8);
    header.writeUInt32LE(offset, at + 12);
    offset += data.length;
  });
  writeFileSync(path, Buffer.concat([header, ...images.map((i) => i.data)]));
}

try {
  // Everything from the full logo first (desktop sizes only).
  const full = join(tmp, "full");
  tauriIcon(join(brand, "peafowl.svg"), full);
  for (const name of readdirSync(full)) {
    if (/\.(png|ico|icns)$/.test(name)) copyFileSync(join(full, name), join(icons, name));
  }

  // Small sizes from the simplified mark.
  const small = join(tmp, "small");
  tauriIcon(join(brand, "peafowl-mark.svg"), small, [16, 20, 24, 32]);
  copyFileSync(join(small, "32x32.png"), join(icons, "32x32.png"));
  copyFileSync(join(small, "32x32.png"), join(icons, "Square30x30Logo.png"));

  // Windows .ico: mark for 16–32 px, full logo above.
  const large = join(tmp, "large");
  tauriIcon(join(brand, "peafowl.svg"), large, [48, 64, 256]);
  writeIco(join(icons, "icon.ico"), [
    ...[16, 20, 24, 32].map((size) => ({ size, data: readFileSync(join(small, `${size}x${size}.png`)) })),
    ...[48, 64, 256].map((size) => ({ size, data: readFileSync(join(large, `${size}x${size}.png`)) })),
  ]);

  // macOS: the tile.
  const tile = join(tmp, "tile");
  tauriIcon(join(brand, "peafowl-app-icon.svg"), tile);
  copyFileSync(join(tile, "icon.icns"), join(icons, "icon.icns"));
  console.log(`Icons written to ${icons}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
