import type { AppTarget } from "@coffee-please/domain";
import { assertServerOnly } from "./boundary.js";

export type EnvRecord = Readonly<Record<string, string | undefined>>;

export interface PublicBrowserConfig {
  supabaseUrl: string | null;
  supabasePublishableKey: string | null;
}

export interface GuestServerConfig {
  appOrigin: string;
  databaseUrl: string;
  orderTokenSecret: string;
}

export interface AdminServerConfig {
  appOrigin: string;
  databaseUrl: string;
  authorizedHostEmail: string;
}

export interface BoundaryStatus {
  appTarget: AppTarget;
  configured: boolean;
  missingKeys: readonly string[];
}

const GUEST_REQUIRED_KEYS = [
  "GUEST_APP_ORIGIN",
  "GUEST_DATABASE_URL",
  "GUEST_ORDER_TOKEN_SECRET",
] as const;

const ADMIN_REQUIRED_KEYS = [
  "ADMIN_APP_ORIGIN",
  "ADMIN_DATABASE_URL",
  "ADMIN_AUTHORIZED_HOST_EMAIL",
] as const;

function readTrimmed(env: EnvRecord, key: string): string | null {
  const raw = env[key];
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readRequired(env: EnvRecord, keys: readonly string[]): Record<string, string> {
  const missing: string[] = [];
  const values: Record<string, string> = {};

  for (const key of keys) {
    const value = readTrimmed(env, key);
    if (value === null) {
      missing.push(key);
    } else {
      values[key] = value;
    }
  }

  if (missing.length > 0) {
    throw new Error(
      `Missing required server environment configuration: ${missing.join(", ")}`,
    );
  }

  return values;
}

export function readPublicBrowserConfig(env: EnvRecord): PublicBrowserConfig {
  assertServerOnly();
  return {
    supabaseUrl: readTrimmed(env, "NEXT_PUBLIC_SUPABASE_URL"),
    supabasePublishableKey: readTrimmed(
      env,
      "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
    ),
  };
}

export function readGuestServerConfig(env: EnvRecord): GuestServerConfig {
  assertServerOnly();
  const values = readRequired(env, GUEST_REQUIRED_KEYS);
  return {
    appOrigin: values["GUEST_APP_ORIGIN"]!,
    databaseUrl: values["GUEST_DATABASE_URL"]!,
    orderTokenSecret: values["GUEST_ORDER_TOKEN_SECRET"]!,
  };
}

export function readAdminServerConfig(env: EnvRecord): AdminServerConfig {
  assertServerOnly();
  const values = readRequired(env, ADMIN_REQUIRED_KEYS);
  return {
    appOrigin: values["ADMIN_APP_ORIGIN"]!,
    databaseUrl: values["ADMIN_DATABASE_URL"]!,
    authorizedHostEmail: values["ADMIN_AUTHORIZED_HOST_EMAIL"]!,
  };
}

export function getBoundaryStatus(
  appTarget: AppTarget,
  env: EnvRecord,
): BoundaryStatus {
  assertServerOnly();
  const requiredKeys =
    appTarget === "guest" ? GUEST_REQUIRED_KEYS : ADMIN_REQUIRED_KEYS;
  const missingKeys = requiredKeys.filter(
    (key) => readTrimmed(env, key) === null,
  );

  return {
    appTarget,
    configured: missingKeys.length === 0,
    missingKeys,
  };
}
