import type { EnvRecord } from "@coffee-please/server";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function readAdminOrigin(raw: string, env: EnvRecord = process.env): URL {
  const vercelEnv = env["VERCEL_ENV"]?.trim() || null;
  if (
    vercelEnv !== null &&
    vercelEnv !== "development" &&
    vercelEnv !== "preview" &&
    vercelEnv !== "production"
  ) {
    throw new Error("Invalid admin application origin.");
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Invalid admin application origin.");
  }

  const loopback = LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  const deployedTier = vercelEnv === "preview" || vercelEnv === "production";
  const validProtocol = loopback
    ? !deployedTier && (url.protocol === "http:" || url.protocol === "https:")
    : url.protocol === "https:";

  if (url.origin !== raw || !validProtocol) {
    throw new Error("Invalid admin application origin.");
  }
  return url;
}
