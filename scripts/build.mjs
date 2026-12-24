/**
 * Cross-browser build script for Friend'sClub.
 *
 * Usage:
 *   node scripts/build.mjs firefox
 *   node scripts/build.mjs chrome
 *
 * Copies the shared src/ files into dist/<target>/ and writes a merged
 * manifest.json using manifests/manifest.base.json + manifests/manifest.<target>.json.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SRC_DIR = path.join(ROOT, "src");
const MANIFESTS_DIR = path.join(ROOT, "manifests");

const VALID_TARGETS = new Set(["firefox", "chrome"]);
const target = (process.argv[2] || "").toLowerCase();

if (!VALID_TARGETS.has(target)) {
  console.error("Usage: node scripts/build.mjs <firefox|chrome>");
  process.exit(1);
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    // Exclude master high-res source icon and old svg from built packages.
    if (entry.name === "Friend'sclub icon.png" || entry.name === "icon.svg") {
      continue;
    }
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function mergeManifests(base, override) {
  return {
    ...base,
    ...override,
  };
}

const outDir = path.join(ROOT, "dist", target);

// Clean previous build output for this target.
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

// Copy all shared extension source files.
copyDirRecursive(SRC_DIR, outDir);

// Generate browser-specific manifest.json.
const baseManifest = readJson(path.join(MANIFESTS_DIR, "manifest.base.json"));
const targetManifest = readJson(path.join(MANIFESTS_DIR, `manifest.${target}.json`));
const mergedManifest = mergeManifests(baseManifest, targetManifest);

fs.writeFileSync(
  path.join(outDir, "manifest.json"),
  JSON.stringify(mergedManifest, null, 2) + "\n",
  "utf8"
);

console.log(`Built ${target} extension at dist/${target}/ (v${mergedManifest.version})`);
