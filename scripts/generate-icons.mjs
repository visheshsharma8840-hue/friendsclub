/**
 * Icon generator for Friend'sClub.
 *
 * Resizes src/icons/Friend'sclub icon.png into 16, 32, 48, 96, and 128 px PNGs.
 * The old procedural bar-graph icon generator has been removed so running
 * `npm run icons` can never overwrite the real Friend'sClub icon.
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ICONS_DIR = path.resolve(__dirname, "..", "src", "icons");
const SOURCE_ICON = path.join(ICONS_DIR, "Friend'sclub icon.png");
const SIZES = [16, 32, 48, 96, 128];

if (!fs.existsSync(SOURCE_ICON)) {
  console.error(
    `Source icon not found: ${SOURCE_ICON}\n` +
      "Refusing to overwrite existing icons. Place your master icon at src/icons/Friend'sclub icon.png."
  );
  process.exit(1);
}

if (process.platform !== "win32") {
  console.error(
    "Automatic resizing uses Windows System.Drawing. On non-Windows systems, " +
      "resize src/icons/Friend'sclub icon.png manually to 16, 32, 48, 96, and 128 px."
  );
  process.exit(1);
}

const psScript = [
  "Add-Type -AssemblyName System.Drawing",
  `$srcPath = '${SOURCE_ICON.replace(/'/g, "''")}'`,
  `$outDir = '${ICONS_DIR.replace(/'/g, "''")}'`,
  "$src = [System.Drawing.Image]::FromFile($srcPath)",
  "try {",
  `  foreach ($sz in @(${SIZES.join(",")})) {`,
  "    $bmp = New-Object System.Drawing.Bitmap($sz, $sz)",
  "    $bmp.SetResolution(96, 96)",
  "    $g = [System.Drawing.Graphics]::FromImage($bmp)",
  "    try {",
  "      $g.Clear([System.Drawing.Color]::Transparent)",
  "      $g.CompositingMode = [System.Drawing.Drawing2D.CompositingMode]::SourceCopy",
  "      $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality",
  "      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic",
  "      $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality",
  "      $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality",
  "      $rect = New-Object System.Drawing.Rectangle(0, 0, $sz, $sz)",
  "      $wrap = New-Object System.Drawing.Imaging.ImageAttributes",
  "      $wrap.SetWrapMode([System.Drawing.Drawing2D.WrapMode]::TileFlipXY)",
  "      $g.DrawImage($src, $rect, 0, 0, $src.Width, $src.Height, [System.Drawing.GraphicsUnit]::Pixel, $wrap)",
  "      $wrap.Dispose()",
  "      $outPath = Join-Path $outDir \"icon-$sz.png\"",
  "      $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)",
  "      Write-Host \"Generated src/icons/icon-$sz.png (${sz}x${sz})\"",
  "    } finally {",
  "      $g.Dispose()",
  "      $bmp.Dispose()",
  "    }",
  "  }",
  "} finally {",
  "  $src.Dispose()",
  "}",
].join("\n");

execFileSync("powershell", ["-NoProfile", "-Command", psScript], { stdio: "inherit" });
