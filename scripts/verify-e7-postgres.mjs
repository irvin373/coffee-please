import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const docker = (args, input) =>
  execFileSync("docker", ["--host", "unix:///var/run/docker.sock", ...args], {
    input,
    encoding: "utf8",
    timeout: 30_000,
  }).trim();
const container = docker([
  "run", "--pull=never", "--rm", "-d",
  "-e", "POSTGRES_PASSWORD=e7_disposable_only", "postgres:17-alpine",
]);

try {
  for (let attempt = 0; ; attempt++) {
    try {
      docker(["exec", container, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"]);
      break;
    } catch (error) {
      if (attempt === 29) throw error;
      await delay(1_000);
    }
  }
  const sql = (input) => docker([
    "exec", "-i", container, "psql", "-U", "postgres", "-q", "-v", "ON_ERROR_STOP=1",
  ], input);
  const directory = new URL("../supabase/migrations/", import.meta.url);
  for (const file of readdirSync(directory).filter((name) => name.endsWith(".sql")).sort()) {
    sql(readFileSync(new URL(file, directory), "utf8"));
  }
  sql(readFileSync(new URL("../supabase/tests/e7-retention.sql", import.meta.url), "utf8"));
  console.log("E7 PostgreSQL: name and history boundaries, host scope, and atomic retention rollup passed.");
} finally {
  docker(["stop", container]);
}
