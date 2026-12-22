import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function collectSourceFiles(dir) {
  const results = [];
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (
      entry.name === "node_modules" ||
      entry.name === ".next" ||
      entry.name === "dist" ||
      entry.name === ".turbo"
    ) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(fullPath));
    } else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

const rules = [
  {
    scope: "apps/guest/src",
    forbidden: [
      /@coffee-please\/admin/,
      /\bapps\/admin\b/,
      /\bADMIN_DATABASE_URL\b/,
      /\bADMIN_AUTHORIZED_HOST_EMAIL\b/,
      /\bSUPABASE_SERVICE_ROLE_KEY\b/,
      /\breadAdminServerConfig\b/,
    ],
    reason: "apps/guest must not import apps/admin or host credentials",
  },
  {
    scope: "apps/admin/src",
    forbidden: [
      /@coffee-please\/guest/,
      /\bapps\/guest\b/,
      /\bGUEST_DATABASE_URL\b/,
      /\bGUEST_ORDER_TOKEN_SECRET\b/,
      /\breadGuestServerConfig\b/,
    ],
    reason: "apps/admin must not import apps/guest or guest token secrets",
  },
  {
    scope: "packages/domain/src",
    forbidden: [
      /from\s+["']react["']/,
      /from\s+["']next/,
      /@coffee-please\/ui/,
      /@coffee-please\/server/,
      /\bprocess\.env\b/,
      /\bwindow\b/,
      /\bdocument\b/,
      /\bREALTIME_SIGNING_PRIVATE_KEY_JWK\b/,
    ],
    reason: "packages/domain must remain pure (no browser state, UI, or server env)",
  },
  {
    scope: "packages/ui/src",
    forbidden: [/@coffee-please\/server/, /\bprocess\.env\b/, /\bREALTIME_SIGNING_PRIVATE_KEY_JWK\b/],
    reason: "packages/ui must not import server packages or read server env",
  },
  {
    scope: "packages/server/src",
    forbidden: [/@coffee-please\/ui/, /@coffee-please\/guest/, /@coffee-please\/admin/],
    reason: "packages/server must not depend on apps or UI packages",
  },
];

const violations = [];

for (const rule of rules) {
  const scopeDir = path.join(rootDir, rule.scope);
  if (!statSync(scopeDir, { throwIfNoEntry: false })?.isDirectory()) {
    violations.push(`Missing expected workspace directory: ${rule.scope}`);
    continue;
  }

  for (const file of collectSourceFiles(scopeDir)) {
    const rel = path.relative(rootDir, file);
    if (rel.includes("__tests__")) {
      continue;
    }
    const content = readFileSync(file, "utf8");
    for (const pattern of rule.forbidden) {
      if (pattern.test(content)) {
        violations.push(`${rel}: matched forbidden pattern ${pattern} (${rule.reason})`);
      }
    }
  }
}

if (violations.length > 0) {
  console.error("Workspace boundary verification FAILED:");
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}

console.log(
  `Workspace boundary verification passed across ${rules.length} architecture scopes.`,
);
