import { execFileSync } from "node:child_process";

const sharedPackages = [
  "@coffee-please/domain",
  "@coffee-please/ui",
  "@coffee-please/server",
];

const requiredAppTasks = [
  "@coffee-please/guest#typecheck",
  "@coffee-please/guest#test",
  "@coffee-please/guest#build",
  "@coffee-please/admin#typecheck",
  "@coffee-please/admin#test",
  "@coffee-please/admin#build",
];

const violations = [];

for (const pkg of sharedPackages) {
  const raw = execFileSync(
    "pnpm",
    [
      "turbo",
      "run",
      "typecheck",
      "test",
      "build",
      `--filter=...${pkg}`,
      "--dry=json",
    ],
    { encoding: "utf8" },
  );
  const plan = JSON.parse(raw);
  const taskIds = new Set((plan.tasks ?? []).map((t) => t.taskId));

  for (const required of requiredAppTasks) {
    if (!taskIds.has(required)) {
      violations.push(
        `Shared change filter "...${pkg}" did not schedule required consumer task "${required}".`,
      );
    }
  }
}

if (violations.length > 0) {
  console.error("Shared-change fan-out verification FAILED:");
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}

console.log(
  `Shared-change fan-out verified: changes in ${sharedPackages.join(", ")} schedule typecheck, test, and build for both guest and admin apps.`,
);
