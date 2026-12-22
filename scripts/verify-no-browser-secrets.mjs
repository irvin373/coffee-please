import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SERVER_ONLY_ENV_KEYS = [
  "GUEST_DATABASE_URL",
  "GUEST_ORDER_TOKEN_SECRET",
  "ADMIN_DATABASE_URL",
  "ADMIN_AUTHORIZED_HOST_EMAIL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "REALTIME_SIGNING_PRIVATE_KEY_JWK",
];

const FORBIDDEN_MARKERS = [
  "__COFFEE_PLEASE_SERVER_ONLY_BOUNDARY__",
  ...SERVER_ONLY_ENV_KEYS,
];

function collectFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(fullPath));
    } else {
      results.push(fullPath);
    }
  }
  return results;
}

const activeCanaryValues = SERVER_ONLY_ENV_KEYS.map((key) => ({
  key,
  value: process.env[key]?.trim() ?? "",
})).filter((entry) => entry.value.length >= 8);

const apps = [
  { rel: "apps/guest", expectedUiUtility: "max-w-md" },
  { rel: "apps/admin", expectedUiUtility: "max-w-2xl" },
];
const violations = [];
let scannedFiles = 0;

for (const { rel: appRel, expectedUiUtility } of apps) {
  const staticDir = path.join(rootDir, appRel, ".next", "static");
  if (!statSync(staticDir, { throwIfNoEntry: false })?.isDirectory()) {
    violations.push(
      `Missing browser output directory: ${path.relative(rootDir, staticDir)}. Run build first.`,
    );
    continue;
  }

  const files = collectFiles(staticDir);
  if (files.length === 0) {
    violations.push(`No built browser assets found under ${appRel}/.next/static.`);
    continue;
  }

  let cssContainsUiUtilities = false;

  for (const file of files) {
    if (!/\.(js|mjs|cjs|css|json|map|txt)$/.test(file)) {
      continue;
    }
    scannedFiles += 1;
    const content = readFileSync(file, "utf8");
    const rel = path.relative(rootDir, file);

    if (file.endsWith(".css") && content.includes(expectedUiUtility)) {
      cssContainsUiUtilities = true;
    }

    for (const marker of FORBIDDEN_MARKERS) {
      if (content.includes(marker)) {
        violations.push(`${rel}: contains forbidden server marker "${marker}"`);
      }
    }

    for (const canary of activeCanaryValues) {
      if (content.includes(canary.value)) {
        violations.push(
          `${rel}: leaks active value of server-only env var "${canary.key}"`,
        );
      }
    }
  }

  if (!cssContainsUiUtilities) {
    violations.push(
      `${appRel}/.next/static/**/*.css: missing expected @coffee-please/ui Tailwind utility "${expectedUiUtility}" (check @source path in globals.css)`,
    );
  }
}

if (violations.length > 0) {
  console.error("Browser secret isolation verification FAILED:");
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}

console.log(
  `Browser secret isolation verified across ${scannedFiles} built browser assets (${activeCanaryValues.length} active canary values checked).`,
);
