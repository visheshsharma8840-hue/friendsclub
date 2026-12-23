/**
 * Validates both dist/firefox and dist/chrome builds to catch missing files,
 * manifest mistakes, accidentally leaked secrets, or unsafe DOM sinks.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const errors = [];

function check(condition, message) {
  if (!condition) errors.push(message);
}

function collectFiles(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

function validateTarget(target) {
  const dir = path.join(ROOT, "dist", target);
  check(fs.existsSync(dir), `Missing dist/${target}/ — run npm run build:${target}`);
  if (!fs.existsSync(dir)) return;

  const manifestPath = path.join(dir, "manifest.json");
  check(fs.existsSync(manifestPath), `dist/${target}/manifest.json is missing`);
  if (!fs.existsSync(manifestPath)) return;

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  check(manifest.manifest_version === 3, `${target}: manifest_version must be 3`);
  check(Boolean(manifest.name && manifest.version), `${target}: name and version required`);
  check(Array.isArray(manifest.permissions), `${target}: permissions array required`);

  // Check popup exists.
  const popupFile = manifest.action?.default_popup;
  check(popupFile && fs.existsSync(path.join(dir, popupFile)), `${target}: popup missing (${popupFile})`);

  // Check icons exist.
  for (const [size, iconPath] of Object.entries(manifest.icons || {})) {
    check(fs.existsSync(path.join(dir, iconPath)), `${target}: icon ${size}px missing (${iconPath})`);
  }

  // Check content scripts & CSS exist.
  for (const cs of manifest.content_scripts || []) {
    for (const jsFile of cs.js || []) {
      check(fs.existsSync(path.join(dir, jsFile)), `${target}: content script missing (${jsFile})`);
    }
    for (const cssFile of cs.css || []) {
      check(fs.existsSync(path.join(dir, cssFile)), `${target}: content CSS missing (${cssFile})`);
    }
  }

  // Target-specific MV3 background checks.
  if (target === "firefox") {
    check(Array.isArray(manifest.background?.scripts) && manifest.background.scripts.length > 0,
      "firefox: background.scripts must be a non-empty array");
    for (const script of manifest.background?.scripts || []) {
      check(fs.existsSync(path.join(dir, script)), `firefox: background script missing (${script})`);
    }
    check(Boolean(manifest.browser_specific_settings?.gecko?.id),
      "firefox: browser_specific_settings.gecko.id is required for AMO");
    check(Boolean(manifest.browser_specific_settings?.gecko?.data_collection_permissions?.required),
      "firefox: data_collection_permissions.required is recommended/required for AMO");
    check(!manifest.background?.service_worker,
      "firefox: should use background.scripts without conflicting service_worker");
  }

  if (target === "chrome") {
    const sw = manifest.background?.service_worker;
    check(Boolean(sw && fs.existsSync(path.join(dir, sw))),
      `chrome: background.service_worker missing (${sw})`);
    check(!manifest.background?.scripts,
      "chrome: should use background.service_worker without background.scripts");
  }

  // Static safety scan across all shipped JS files.
  const files = collectFiles(dir).filter((f) => f.endsWith(".js"));
  const forbidden = [
    { pattern: /\bservice_role\b/i, label: "service_role key reference" },
    { pattern: /SUPABASE_SERVICE_ROLE_KEY/, label: "SUPABASE_SERVICE_ROLE_KEY reference" },
    { pattern: /\bsb_secret_[A-Za-z0-9_-]+/, label: "Supabase secret key (sb_secret_)" },
    { pattern: /\beyJhbGci[A-Za-z0-9_.-]{20,}/, label: "hardcoded JWT secret token" },
    { pattern: /\.innerHTML\s*=/, label: "innerHTML assignment (use textContent/DOM APIs)" },
    { pattern: /\.outerHTML\s*=/, label: "outerHTML assignment" },
    { pattern: /\beval\s*\(/, label: "eval() call" },
    { pattern: /\bnew\s+Function\s*\(/, label: "new Function() call" },
  ];

  for (const file of files) {
    const content = fs.readFileSync(file, "utf8");
    const rel = path.relative(ROOT, file);
    for (const rule of forbidden) {
      if (rule.pattern.test(content)) {
        errors.push(`${rel}: forbidden ${rule.label}`);
      }
    }
  }
}

validateTarget("firefox");
validateTarget("chrome");

if (errors.length > 0) {
  console.error("Validation FAILED:");
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log("Validation PASSED for dist/firefox and dist/chrome.");
