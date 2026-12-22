import { createPublicKey } from "node:crypto";
import type { AppTarget } from "@coffee-please/domain";
import { assertServerOnly } from "./boundary.js";
import { readRealtimeSigningConfig, type RealtimeSigningConfig } from "./realtime.js";

export type EnvRecord = Readonly<Record<string, string | undefined>>;

export type DeploymentEnvironment = "development" | "preview" | "production";
export type DataEnvironment = "development" | "production";
export type ReleaseDeploymentTarget = "preview" | "production";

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
  issues?: readonly string[];
}

export interface ReleaseValidationIssue {
  readonly code: string;
  readonly keys: readonly string[];
  readonly message: string;
}

export interface ValidatedReleaseEnvironment {
  readonly ok: true;
  readonly target: ReleaseDeploymentTarget;
  readonly dataEnvironment: DataEnvironment;
  readonly guestOrigin: string;
  readonly adminOrigin: string;
  readonly adminAuthCallbackUrl: string;
  readonly supabaseUrl: string;
  readonly supabaseProjectRef: string | null;
}

export type ReleaseEnvironmentValidationResult =
  | ValidatedReleaseEnvironment
  | {
      readonly ok: false;
      readonly target: ReleaseDeploymentTarget;
      readonly issues: readonly ReleaseValidationIssue[];
    };

export interface ReleaseAppEnvPair {
  readonly guestEnv: EnvRecord;
  readonly adminEnv: EnvRecord;
}

export interface EnvironmentIsolationInput {
  readonly preview: ReleaseAppEnvPair;
  readonly production: ReleaseAppEnvPair;
}

export type EnvironmentIsolationValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly issues: readonly ReleaseValidationIssue[] };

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

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const PRIVILEGED_DB_ROLES = new Set([
  "postgres",
  "supabase_admin",
  "supabase_auth_admin",
  "supabase_storage_admin",
  "service_role",
  "coffee_owner",
  "coffee_maintenance",
  "coffee_realtime",
]);

const PRIVILEGED_JWT_ROLES = new Set([
  "service_role",
  "supabase_admin",
  "postgres",
  "supabase_auth_admin",
  "supabase_storage_admin",
  "coffee_owner",
]);

const MIN_GUEST_ORDER_TOKEN_SECRET_LENGTH = 16;
const BASIC_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const FORBIDDEN_DB_QUERY_PARAMS = new Set([
  "user",
  "username",
  "password",
  "passfile",
  "host",
  "hostaddr",
  "port",
  "dbname",
  "database",
  "options",
  "service",
  "replication",
]);

function readTrimmed(env: EnvRecord, key: string): string | null {
  const raw = env[key];
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function safeParseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

function formatIssueError(issue: ReleaseValidationIssue): Error {
  return new Error(
    `Invalid server environment configuration [${issue.keys.join(", ")}: ${issue.code}]: ${issue.message}`,
  );
}

interface TierEvaluation {
  readonly vercelEnv: DeploymentEnvironment | null;
  readonly dataEnv: DataEnvironment | null;
  readonly isDeployedTier: boolean;
  readonly missingDataEnvKey: boolean;
  readonly issues: ReleaseValidationIssue[];
}

function evaluateEnvironmentTier(env: EnvRecord): TierEvaluation {
  const issues: ReleaseValidationIssue[] = [];
  const rawVercelEnv = readTrimmed(env, "VERCEL_ENV");
  const rawDataEnv = readTrimmed(env, "COFFEE_PLEASE_DATA_ENV");

  let vercelEnv: DeploymentEnvironment | null = null;
  if (rawVercelEnv !== null) {
    if (
      rawVercelEnv === "development" ||
      rawVercelEnv === "preview" ||
      rawVercelEnv === "production"
    ) {
      vercelEnv = rawVercelEnv;
    } else {
      issues.push({
        code: "INVALID_DEPLOYMENT_TIER",
        keys: ["VERCEL_ENV"],
        message: "VERCEL_ENV must be development, preview, or production when set.",
      });
    }
  }

  let dataEnv: DataEnvironment | null = null;
  if (rawDataEnv !== null) {
    if (rawDataEnv === "development" || rawDataEnv === "production") {
      dataEnv = rawDataEnv;
    } else {
      issues.push({
        code: "INVALID_DATA_ENVIRONMENT",
        keys: ["COFFEE_PLEASE_DATA_ENV"],
        message:
          "COFFEE_PLEASE_DATA_ENV must be development or production (no third data environment).",
      });
    }
  }

  const isDeployedTier = vercelEnv === "preview" || vercelEnv === "production";
  let missingDataEnvKey = false;

  if (vercelEnv === "preview") {
    if (rawDataEnv === null) {
      missingDataEnvKey = true;
      issues.push({
        code: "MISSING_DATA_ENVIRONMENT",
        keys: ["VERCEL_ENV", "COFFEE_PLEASE_DATA_ENV"],
        message:
          "COFFEE_PLEASE_DATA_ENV is required when VERCEL_ENV is preview and must equal development.",
      });
    } else if (dataEnv === "production") {
      issues.push({
        code: "PREVIEW_TARGETS_PRODUCTION",
        keys: ["VERCEL_ENV", "COFFEE_PLEASE_DATA_ENV"],
        message:
          "Preview deployments must never target production data (VERCEL_ENV=preview requires COFFEE_PLEASE_DATA_ENV=development).",
      });
    }
  } else if (vercelEnv === "production") {
    if (rawDataEnv === null) {
      missingDataEnvKey = true;
      issues.push({
        code: "MISSING_DATA_ENVIRONMENT",
        keys: ["VERCEL_ENV", "COFFEE_PLEASE_DATA_ENV"],
        message:
          "COFFEE_PLEASE_DATA_ENV is required when VERCEL_ENV is production and must equal production.",
      });
    } else if (dataEnv === "development") {
      issues.push({
        code: "PRODUCTION_TARGETS_DEVELOPMENT",
        keys: ["VERCEL_ENV", "COFFEE_PLEASE_DATA_ENV"],
        message:
          "Production deployments require COFFEE_PLEASE_DATA_ENV=production.",
      });
    }
  } else if (vercelEnv === "development" && dataEnv === "production") {
    issues.push({
      code: "DEVELOPMENT_TARGETS_PRODUCTION",
      keys: ["VERCEL_ENV", "COFFEE_PLEASE_DATA_ENV"],
      message:
        "Development deployments must not target COFFEE_PLEASE_DATA_ENV=production.",
    });
  }

  if (isDeployedTier && readTrimmed(env, "COFFEE_PLEASE_MENU_PREVIEW") === "1") {
    issues.push({
      code: "MENU_PREVIEW_FORBIDDEN_IN_DEPLOYED_TIER",
      keys: ["COFFEE_PLEASE_MENU_PREVIEW", "VERCEL_ENV"],
      message:
        "COFFEE_PLEASE_MENU_PREVIEW=1 is forbidden when VERCEL_ENV is preview or production.",
    });
  }

  return {
    vercelEnv,
    dataEnv,
    isDeployedTier,
    missingDataEnvKey,
    issues,
  };
}

function validateAppOriginValue(
  raw: string,
  key: "GUEST_APP_ORIGIN" | "ADMIN_APP_ORIGIN",
  isDeployedTier: boolean,
): { readonly url: URL | null; readonly issue: ReleaseValidationIssue | null } {
  const url = safeParseUrl(raw);
  if (!url || url.origin !== raw) {
    return {
      url: null,
      issue: {
        code: "INVALID_APP_ORIGIN",
        keys: [key],
        message: `${key} must be an exact URL origin with no trailing slash, path, query, fragment, or credentials.`,
      },
    };
  }

  const loopback = isLoopbackHostname(url.hostname);
  if (loopback) {
    if (isDeployedTier) {
      return {
        url: null,
        issue: {
          code: "LOOPBACK_ORIGIN_FORBIDDEN",
          keys: [key, "VERCEL_ENV"],
          message: `${key} cannot use a loopback host when VERCEL_ENV is preview or production.`,
        },
      };
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return {
        url: null,
        issue: {
          code: "INVALID_ORIGIN_PROTOCOL",
          keys: [key],
          message: `${key} must use http: or https: on loopback hosts.`,
        },
      };
    }
  } else if (url.protocol !== "https:") {
    return {
      url: null,
      issue: {
        code: "HTTPS_ORIGIN_REQUIRED",
        keys: [key],
        message: `${key} must use https: on non-loopback hosts.`,
      },
    };
  }

  return { url, issue: null };
}

interface ParsedDatabaseInfo {
  readonly url: URL;
  readonly baseRole: string;
  readonly supabaseProjectRef: string | null;
  readonly canonicalTarget: string;
}

function isSupabasePoolerHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "pooler.supabase.com" || host.endsWith(".pooler.supabase.com");
}

function extractDatabaseSupabaseProjectRef(url: URL, decodedUsername: string): string | null {
  const host = url.hostname.toLowerCase();
  if (host.endsWith(".pooler.supabase.com") && host.length > ".pooler.supabase.com".length) {
    const dotIndex = decodedUsername.indexOf(".");
    if (dotIndex > 0 && dotIndex < decodedUsername.length - 1) {
      const ref = decodedUsername.slice(dotIndex + 1).trim().toLowerCase();
      return ref.length > 0 && !ref.includes(".") ? ref : null;
    }
    return null;
  }

  if (host.startsWith("db.") && host.endsWith(".supabase.co")) {
    const ref = host.slice("db.".length, -".supabase.co".length).trim().toLowerCase();
    return ref.length > 0 && !ref.includes(".") ? ref : null;
  }

  return null;
}

function computeCanonicalDatabaseTarget(url: URL, supabaseProjectRef: string | null): string {
  const host = url.hostname.toLowerCase();
  const pathname = url.pathname || "/postgres";
  if (supabaseProjectRef !== null) {
    return `supabase:${supabaseProjectRef}:${pathname}`;
  }
  const port = url.port || "5432";
  return `direct:${host}:${port}:${pathname}`;
}

function validateDatabaseUrlValue(
  raw: string,
  key: "GUEST_DATABASE_URL" | "ADMIN_DATABASE_URL",
  appTarget: AppTarget,
  isDeployedTier: boolean,
): { readonly info: ParsedDatabaseInfo | null; readonly issue: ReleaseValidationIssue | null } {
  const url = safeParseUrl(raw);
  if (!url || (url.protocol !== "postgres:" && url.protocol !== "postgresql:") || !url.hostname) {
    return {
      info: null,
      issue: {
        code: "INVALID_DATABASE_URL",
        keys: [key],
        message: `${key} must be a valid postgres: or postgresql: URL.`,
      },
    };
  }

  for (const paramKey of url.searchParams.keys()) {
    if (FORBIDDEN_DB_QUERY_PARAMS.has(paramKey.trim().toLowerCase())) {
      return {
        info: null,
        issue: {
          code: "FORBIDDEN_DATABASE_QUERY_PARAM",
          keys: [key],
          message: `${key} must not override connection identity, host, port, database, or session options via query parameters.`,
        },
      };
    }
  }

  if (isDeployedTier && isLoopbackHostname(url.hostname)) {
    return {
      info: null,
      issue: {
        code: "LOOPBACK_DATABASE_FORBIDDEN",
        keys: [key, "VERCEL_ENV"],
        message: `${key} cannot target a loopback database host when VERCEL_ENV is preview or production.`,
      },
    };
  }

  let decodedUsername = "";
  try {
    decodedUsername = decodeURIComponent(url.username).trim();
  } catch {
    return {
      info: null,
      issue: {
        code: "INVALID_DATABASE_USERNAME",
        keys: [key],
        message: `${key} contains malformed percent-encoding in the database role.`,
      },
    };
  }

  const baseRole = (decodedUsername.split(".")[0] ?? "").trim().toLowerCase();

  if (isDeployedTier && baseRole.length === 0) {
    return {
      info: null,
      issue: {
        code: "MISSING_DATABASE_ROLE",
        keys: [key],
        message: `${key} must specify an explicit restricted database role in preview and production.`,
      },
    };
  }

  if (baseRole.length > 0 && PRIVILEGED_DB_ROLES.has(baseRole)) {
    return {
      info: null,
      issue: {
        code: "PRIVILEGED_DATABASE_ROLE_FORBIDDEN",
        keys: [key],
        message: `${key} must not connect with a privileged owner, service, or realtime database role.`,
      },
    };
  }

  if (appTarget === "guest" && baseRole === "coffee_admin_app") {
    return {
      info: null,
      issue: {
        code: "CROSS_APP_DATABASE_ROLE_FORBIDDEN",
        keys: [key],
        message: "GUEST_DATABASE_URL must not use the coffee_admin_app role.",
      },
    };
  }

  if (appTarget === "admin" && baseRole === "coffee_guest_app") {
    return {
      info: null,
      issue: {
        code: "CROSS_APP_DATABASE_ROLE_FORBIDDEN",
        keys: [key],
        message: "ADMIN_DATABASE_URL must not use the coffee_guest_app role.",
      },
    };
  }

  const supabaseProjectRef = extractDatabaseSupabaseProjectRef(url, decodedUsername);
  if (isSupabasePoolerHost(url.hostname) && (baseRole.length === 0 || supabaseProjectRef === null)) {
    return {
      info: null,
      issue: {
        code: "UNSCOPED_SUPABASE_POOLER_ROLE",
        keys: [key],
        message: `${key} on Supabase pooler hosts must specify a project-scoped username (<role>.<projectRef>).`,
      },
    };
  }

  const canonicalTarget = computeCanonicalDatabaseTarget(url, supabaseProjectRef);

  return {
    info: {
      url,
      baseRole,
      supabaseProjectRef,
      canonicalTarget,
    },
    issue: null,
  };
}

function extractSupabaseUrlProjectRef(url: URL): string | null {
  const host = url.hostname.toLowerCase();
  if (host.endsWith(".supabase.co")) {
    const ref = host.slice(0, -".supabase.co".length).trim().toLowerCase();
    return ref.length > 0 && !ref.includes(".") ? ref : null;
  }
  return null;
}

interface EvaluatedPublicConfig {
  readonly config: PublicBrowserConfig;
  readonly supabaseProjectRef: string | null;
  readonly issues: ReleaseValidationIssue[];
}

function evaluatePublicBrowserConfig(
  env: EnvRecord,
  isDeployedTier: boolean,
): EvaluatedPublicConfig {
  const issues: ReleaseValidationIssue[] = [];
  const supabaseUrl = readTrimmed(env, "NEXT_PUBLIC_SUPABASE_URL");
  const supabasePublishableKey = readTrimmed(env, "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY");
  let supabaseProjectRef: string | null = null;

  if (supabaseUrl !== null) {
    const url = safeParseUrl(supabaseUrl);
    if (!url || url.origin !== supabaseUrl) {
      issues.push({
        code: "INVALID_SUPABASE_URL",
        keys: ["NEXT_PUBLIC_SUPABASE_URL"],
        message:
          "NEXT_PUBLIC_SUPABASE_URL must be an exact origin URL with no trailing slash, path, query, fragment, or credentials.",
      });
    } else {
      const loopback = isLoopbackHostname(url.hostname);
      if (loopback) {
        if (isDeployedTier) {
          issues.push({
            code: "LOOPBACK_SUPABASE_URL_FORBIDDEN",
            keys: ["NEXT_PUBLIC_SUPABASE_URL", "VERCEL_ENV"],
            message:
              "NEXT_PUBLIC_SUPABASE_URL cannot use a loopback host when VERCEL_ENV is preview or production.",
          });
        } else if (url.protocol !== "http:" && url.protocol !== "https:") {
          issues.push({
            code: "INVALID_SUPABASE_URL_PROTOCOL",
            keys: ["NEXT_PUBLIC_SUPABASE_URL"],
            message: "NEXT_PUBLIC_SUPABASE_URL must use http: or https:.",
          });
        }
      } else if (url.protocol !== "https:") {
        issues.push({
          code: "HTTPS_SUPABASE_URL_REQUIRED",
          keys: ["NEXT_PUBLIC_SUPABASE_URL"],
          message: "NEXT_PUBLIC_SUPABASE_URL must use https: on non-loopback hosts.",
        });
      }
      supabaseProjectRef = extractSupabaseUrlProjectRef(url);
    }
  }

  if (supabasePublishableKey !== null) {
    if (/^sb_secret_/i.test(supabasePublishableKey)) {
      issues.push({
        code: "SECRET_SUPABASE_KEY_FORBIDDEN",
        keys: ["NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"],
        message:
          "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY must not contain a Supabase secret key (sb_secret_*).",
      });
    }

    const serviceRoleKey = readTrimmed(env, "SUPABASE_SERVICE_ROLE_KEY");
    if (serviceRoleKey !== null && serviceRoleKey === supabasePublishableKey) {
      issues.push({
        code: "SERVICE_ROLE_KEY_IN_PUBLIC_CONFIG",
        keys: ["NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"],
        message:
          "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY must not match SUPABASE_SERVICE_ROLE_KEY.",
      });
    }

    const jwtParts = supabasePublishableKey.split(".");
    if (jwtParts.length === 3) {
      let headerLooksJwt = false;
      try {
        const parsedHeader = JSON.parse(
          Buffer.from(jwtParts[0]!, "base64url").toString("utf8"),
        ) as unknown;
        headerLooksJwt =
          isObjectRecord(parsedHeader) &&
          ("alg" in parsedHeader || "typ" in parsedHeader);
      } catch {
        headerLooksJwt = false;
      }

      try {
        const parsedPayload = JSON.parse(
          Buffer.from(jwtParts[1]!, "base64url").toString("utf8"),
        ) as unknown;
        if (isObjectRecord(parsedPayload)) {
          const role = parsedPayload["role"];
          if (typeof role === "string" && PRIVILEGED_JWT_ROLES.has(role.trim().toLowerCase())) {
            issues.push({
              code: "PRIVILEGED_SUPABASE_JWT_ROLE_FORBIDDEN",
              keys: ["NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"],
              message:
                "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY must not carry a privileged JWT role.",
            });
          }
        } else if (headerLooksJwt) {
          issues.push({
            code: "MALFORMED_SUPABASE_JWT_KEY",
            keys: ["NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"],
            message: "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY contains an invalid JWT payload.",
          });
        }
      } catch {
        if (headerLooksJwt) {
          issues.push({
            code: "MALFORMED_SUPABASE_JWT_KEY",
            keys: ["NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"],
            message: "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY contains an invalid JWT payload.",
          });
        }
      }
    }
  }

  return {
    config: {
      supabaseUrl,
      supabasePublishableKey,
    },
    supabaseProjectRef,
    issues,
  };
}

function peekDatabaseProjectRef(env: EnvRecord, key: "GUEST_DATABASE_URL" | "ADMIN_DATABASE_URL"): string | null {
  const raw = readTrimmed(env, key);
  if (raw === null) {
    return null;
  }
  const url = safeParseUrl(raw);
  if (!url || (url.protocol !== "postgres:" && url.protocol !== "postgresql:")) {
    return null;
  }
  try {
    const decodedUsername = decodeURIComponent(url.username).trim();
    return extractDatabaseSupabaseProjectRef(url, decodedUsername);
  } catch {
    return null;
  }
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
  const tier = evaluateEnvironmentTier(env);
  if (tier.issues.length > 0) {
    throw formatIssueError(tier.issues[0]!);
  }

  const evaluated = evaluatePublicBrowserConfig(env, tier.isDeployedTier);
  if (evaluated.issues.length > 0) {
    throw formatIssueError(evaluated.issues[0]!);
  }

  if (evaluated.supabaseProjectRef !== null) {
    for (const dbKey of ["GUEST_DATABASE_URL", "ADMIN_DATABASE_URL"] as const) {
      const dbRef = peekDatabaseProjectRef(env, dbKey);
      if (dbRef !== null && dbRef !== evaluated.supabaseProjectRef) {
        throw formatIssueError({
          code: "SUPABASE_PROJECT_REF_MISMATCH",
          keys: ["NEXT_PUBLIC_SUPABASE_URL", dbKey],
          message: `NEXT_PUBLIC_SUPABASE_URL and ${dbKey} reference different Supabase projects.`,
        });
      }
    }
  }

  return evaluated.config;
}

export function readGuestServerConfig(env: EnvRecord): GuestServerConfig {
  assertServerOnly();
  const values = readRequired(env, GUEST_REQUIRED_KEYS);
  const tier = evaluateEnvironmentTier(env);
  if (tier.issues.length > 0) {
    throw formatIssueError(tier.issues[0]!);
  }

  const appOrigin = values["GUEST_APP_ORIGIN"]!;
  const databaseUrl = values["GUEST_DATABASE_URL"]!;
  const orderTokenSecret = values["GUEST_ORDER_TOKEN_SECRET"]!;

  const originCheck = validateAppOriginValue(appOrigin, "GUEST_APP_ORIGIN", tier.isDeployedTier);
  if (originCheck.issue) {
    throw formatIssueError(originCheck.issue);
  }

  const dbCheck = validateDatabaseUrlValue(
    databaseUrl,
    "GUEST_DATABASE_URL",
    "guest",
    tier.isDeployedTier,
  );
  if (dbCheck.issue) {
    throw formatIssueError(dbCheck.issue);
  }

  if (orderTokenSecret.length < MIN_GUEST_ORDER_TOKEN_SECRET_LENGTH) {
    throw formatIssueError({
      code: "WEAK_ORDER_TOKEN_SECRET",
      keys: ["GUEST_ORDER_TOKEN_SECRET"],
      message: `GUEST_ORDER_TOKEN_SECRET must be at least ${MIN_GUEST_ORDER_TOKEN_SECRET_LENGTH} characters.`,
    });
  }

  const publicEval = evaluatePublicBrowserConfig(env, tier.isDeployedTier);
  if (publicEval.issues.length > 0) {
    throw formatIssueError(publicEval.issues[0]!);
  }

  if (
    publicEval.supabaseProjectRef !== null &&
    dbCheck.info?.supabaseProjectRef !== null &&
    dbCheck.info?.supabaseProjectRef !== undefined &&
    publicEval.supabaseProjectRef !== dbCheck.info.supabaseProjectRef
  ) {
    throw formatIssueError({
      code: "SUPABASE_PROJECT_REF_MISMATCH",
      keys: ["NEXT_PUBLIC_SUPABASE_URL", "GUEST_DATABASE_URL"],
      message:
        "NEXT_PUBLIC_SUPABASE_URL and GUEST_DATABASE_URL reference different Supabase projects.",
    });
  }

  return {
    appOrigin,
    databaseUrl,
    orderTokenSecret,
  };
}

export function readAdminServerConfig(env: EnvRecord): AdminServerConfig {
  assertServerOnly();
  const values = readRequired(env, ADMIN_REQUIRED_KEYS);
  const tier = evaluateEnvironmentTier(env);
  if (tier.issues.length > 0) {
    throw formatIssueError(tier.issues[0]!);
  }

  const appOrigin = values["ADMIN_APP_ORIGIN"]!;
  const databaseUrl = values["ADMIN_DATABASE_URL"]!;
  const authorizedHostEmail = values["ADMIN_AUTHORIZED_HOST_EMAIL"]!;

  const originCheck = validateAppOriginValue(appOrigin, "ADMIN_APP_ORIGIN", tier.isDeployedTier);
  if (originCheck.issue) {
    throw formatIssueError(originCheck.issue);
  }

  const dbCheck = validateDatabaseUrlValue(
    databaseUrl,
    "ADMIN_DATABASE_URL",
    "admin",
    tier.isDeployedTier,
  );
  if (dbCheck.issue) {
    throw formatIssueError(dbCheck.issue);
  }

  if (!BASIC_EMAIL_PATTERN.test(authorizedHostEmail)) {
    throw formatIssueError({
      code: "INVALID_AUTHORIZED_HOST_EMAIL",
      keys: ["ADMIN_AUTHORIZED_HOST_EMAIL"],
      message: "ADMIN_AUTHORIZED_HOST_EMAIL must be a valid email address.",
    });
  }

  const publicEval = evaluatePublicBrowserConfig(env, tier.isDeployedTier);
  if (publicEval.issues.length > 0) {
    throw formatIssueError(publicEval.issues[0]!);
  }

  if (
    publicEval.supabaseProjectRef !== null &&
    dbCheck.info?.supabaseProjectRef !== null &&
    dbCheck.info?.supabaseProjectRef !== undefined &&
    publicEval.supabaseProjectRef !== dbCheck.info.supabaseProjectRef
  ) {
    throw formatIssueError({
      code: "SUPABASE_PROJECT_REF_MISMATCH",
      keys: ["NEXT_PUBLIC_SUPABASE_URL", "ADMIN_DATABASE_URL"],
      message:
        "NEXT_PUBLIC_SUPABASE_URL and ADMIN_DATABASE_URL reference different Supabase projects.",
    });
  }

  return {
    appOrigin,
    databaseUrl,
    authorizedHostEmail,
  };
}

function formatBoundaryIssueCode(issue: ReleaseValidationIssue): string {
  return `${issue.keys.join("+")}:${issue.code}`;
}

export function getBoundaryStatus(
  appTarget: AppTarget,
  env: EnvRecord,
): BoundaryStatus {
  assertServerOnly();
  const requiredKeys =
    appTarget === "guest" ? GUEST_REQUIRED_KEYS : ADMIN_REQUIRED_KEYS;
  const missingKeys: string[] = requiredKeys.filter(
    (key) => readTrimmed(env, key) === null,
  );

  const tier = evaluateEnvironmentTier(env);
  if (tier.missingDataEnvKey && !missingKeys.includes("COFFEE_PLEASE_DATA_ENV")) {
    missingKeys.push("COFFEE_PLEASE_DATA_ENV");
  }

  const structuredIssues: ReleaseValidationIssue[] = [...tier.issues];
  const publicEval = evaluatePublicBrowserConfig(env, tier.isDeployedTier);
  structuredIssues.push(...publicEval.issues);

  if (appTarget === "guest") {
    const appOrigin = readTrimmed(env, "GUEST_APP_ORIGIN");
    if (appOrigin !== null) {
      const originCheck = validateAppOriginValue(
        appOrigin,
        "GUEST_APP_ORIGIN",
        tier.isDeployedTier,
      );
      if (originCheck.issue) {
        structuredIssues.push(originCheck.issue);
      }
    }

    const databaseUrl = readTrimmed(env, "GUEST_DATABASE_URL");
    if (databaseUrl !== null) {
      const dbCheck = validateDatabaseUrlValue(
        databaseUrl,
        "GUEST_DATABASE_URL",
        "guest",
        tier.isDeployedTier,
      );
      if (dbCheck.issue) {
        structuredIssues.push(dbCheck.issue);
      } else if (
        publicEval.supabaseProjectRef !== null &&
        dbCheck.info?.supabaseProjectRef !== null &&
        dbCheck.info?.supabaseProjectRef !== undefined &&
        publicEval.supabaseProjectRef !== dbCheck.info.supabaseProjectRef
      ) {
        structuredIssues.push({
          code: "SUPABASE_PROJECT_REF_MISMATCH",
          keys: ["NEXT_PUBLIC_SUPABASE_URL", "GUEST_DATABASE_URL"],
          message:
            "NEXT_PUBLIC_SUPABASE_URL and GUEST_DATABASE_URL reference different Supabase projects.",
        });
      }
    }

    const orderTokenSecret = readTrimmed(env, "GUEST_ORDER_TOKEN_SECRET");
    if (
      orderTokenSecret !== null &&
      orderTokenSecret.length < MIN_GUEST_ORDER_TOKEN_SECRET_LENGTH
    ) {
      structuredIssues.push({
        code: "WEAK_ORDER_TOKEN_SECRET",
        keys: ["GUEST_ORDER_TOKEN_SECRET"],
        message: `GUEST_ORDER_TOKEN_SECRET must be at least ${MIN_GUEST_ORDER_TOKEN_SECRET_LENGTH} characters.`,
      });
    }
  } else {
    const appOrigin = readTrimmed(env, "ADMIN_APP_ORIGIN");
    if (appOrigin !== null) {
      const originCheck = validateAppOriginValue(
        appOrigin,
        "ADMIN_APP_ORIGIN",
        tier.isDeployedTier,
      );
      if (originCheck.issue) {
        structuredIssues.push(originCheck.issue);
      }
    }

    const databaseUrl = readTrimmed(env, "ADMIN_DATABASE_URL");
    if (databaseUrl !== null) {
      const dbCheck = validateDatabaseUrlValue(
        databaseUrl,
        "ADMIN_DATABASE_URL",
        "admin",
        tier.isDeployedTier,
      );
      if (dbCheck.issue) {
        structuredIssues.push(dbCheck.issue);
      } else if (
        publicEval.supabaseProjectRef !== null &&
        dbCheck.info?.supabaseProjectRef !== null &&
        dbCheck.info?.supabaseProjectRef !== undefined &&
        publicEval.supabaseProjectRef !== dbCheck.info.supabaseProjectRef
      ) {
        structuredIssues.push({
          code: "SUPABASE_PROJECT_REF_MISMATCH",
          keys: ["NEXT_PUBLIC_SUPABASE_URL", "ADMIN_DATABASE_URL"],
          message:
            "NEXT_PUBLIC_SUPABASE_URL and ADMIN_DATABASE_URL reference different Supabase projects.",
        });
      }
    }

    const authorizedHostEmail = readTrimmed(env, "ADMIN_AUTHORIZED_HOST_EMAIL");
    if (authorizedHostEmail !== null && !BASIC_EMAIL_PATTERN.test(authorizedHostEmail)) {
      structuredIssues.push({
        code: "INVALID_AUTHORIZED_HOST_EMAIL",
        keys: ["ADMIN_AUTHORIZED_HOST_EMAIL"],
        message: "ADMIN_AUTHORIZED_HOST_EMAIL must be a valid email address.",
      });
    }
  }

  if (structuredIssues.length === 0) {
    return {
      appTarget,
      configured: missingKeys.length === 0,
      missingKeys,
    };
  }

  return {
    appTarget,
    configured: false,
    missingKeys,
    issues: structuredIssues.map(formatBoundaryIssueCode),
  };
}

interface RealtimePublicCoordinates {
  readonly x: string;
  readonly y: string;
  readonly kid?: string;
}

function extractRealtimePublicCoordinates(
  env: EnvRecord,
): { readonly coords: RealtimePublicCoordinates | null; readonly issue: ReleaseValidationIssue | null } {
  const raw = readTrimmed(env, "REALTIME_SIGNING_PRIVATE_KEY_JWK");
  if (raw === null) {
    return {
      coords: null,
      issue: {
        code: "MISSING_REALTIME_SIGNING_KEY",
        keys: ["REALTIME_SIGNING_PRIVATE_KEY_JWK"],
        message: "REALTIME_SIGNING_PRIVATE_KEY_JWK is required for deployed release environments.",
      },
    };
  }

  let signingConfig: RealtimeSigningConfig | null = null;
  try {
    signingConfig = readRealtimeSigningConfig(env);
  } catch {
    return {
      coords: null,
      issue: {
        code: "INVALID_REALTIME_SIGNING_KEY",
        keys: ["REALTIME_SIGNING_PRIVATE_KEY_JWK"],
        message: "REALTIME_SIGNING_PRIVATE_KEY_JWK must be a valid EC P-256 ES256 private JWK.",
      },
    };
  }

  if (!signingConfig) {
    return {
      coords: null,
      issue: {
        code: "MISSING_REALTIME_SIGNING_KEY",
        keys: ["REALTIME_SIGNING_PRIVATE_KEY_JWK"],
        message: "REALTIME_SIGNING_PRIVATE_KEY_JWK is required for deployed release environments.",
      },
    };
  }

  const publicJwk = createPublicKey(signingConfig.privateKey).export({ format: "jwk" });
  if (typeof publicJwk.x !== "string" || typeof publicJwk.y !== "string") {
    return {
      coords: null,
      issue: {
        code: "INVALID_REALTIME_SIGNING_KEY",
        keys: ["REALTIME_SIGNING_PRIVATE_KEY_JWK"],
        message: "REALTIME_SIGNING_PRIVATE_KEY_JWK did not produce valid EC P-256 coordinates.",
      },
    };
  }

  return {
    coords: {
      x: publicJwk.x,
      y: publicJwk.y,
      kid: signingConfig.kid,
    },
    issue: null,
  };
}

function collectRequiredKeysIssues(
  env: EnvRecord,
  keys: readonly string[],
  scopePrefix: "GUEST" | "ADMIN",
): ReleaseValidationIssue[] {
  const issues: ReleaseValidationIssue[] = [];
  for (const key of keys) {
    if (readTrimmed(env, key) === null) {
      issues.push({
        code: `${scopePrefix}_MISSING_REQUIRED_KEY`,
        keys: [key],
        message: `${key} is required for ${scopePrefix.toLowerCase()} release configuration.`,
      });
    }
  }
  return issues;
}

export function validateReleaseEnvironment(input: {
  readonly target: ReleaseDeploymentTarget;
  readonly guestEnv: EnvRecord;
  readonly adminEnv: EnvRecord;
}): ReleaseEnvironmentValidationResult {
  assertServerOnly();
  const { target, guestEnv, adminEnv } = input;
  const issues: ReleaseValidationIssue[] = [];

  if (target !== "preview" && target !== "production") {
    return {
      ok: false,
      target,
      issues: [
        {
          code: "INVALID_RELEASE_TARGET",
          keys: ["VERCEL_ENV"],
          message: "Release validation target must be preview or production.",
        },
      ],
    };
  }

  const guestDeclaredVercel = readTrimmed(guestEnv, "VERCEL_ENV");
  if (guestDeclaredVercel !== null && guestDeclaredVercel !== target) {
    issues.push({
      code: "GUEST_VERCEL_ENV_TARGET_MISMATCH",
      keys: ["VERCEL_ENV"],
      message: "Guest VERCEL_ENV does not match the requested deployment target.",
    });
  }

  const adminDeclaredVercel = readTrimmed(adminEnv, "VERCEL_ENV");
  if (adminDeclaredVercel !== null && adminDeclaredVercel !== target) {
    issues.push({
      code: "ADMIN_VERCEL_ENV_TARGET_MISMATCH",
      keys: ["VERCEL_ENV"],
      message: "Admin VERCEL_ENV does not match the requested deployment target.",
    });
  }

  const effectiveGuestEnv: EnvRecord = {
    ...guestEnv,
    VERCEL_ENV: guestDeclaredVercel ?? target,
  };
  const effectiveAdminEnv: EnvRecord = {
    ...adminEnv,
    VERCEL_ENV: adminDeclaredVercel ?? target,
  };

  const guestTier = evaluateEnvironmentTier(effectiveGuestEnv);
  issues.push(...guestTier.issues);
  const adminTier = evaluateEnvironmentTier(effectiveAdminEnv);
  issues.push(...adminTier.issues);

  issues.push(
    ...collectRequiredKeysIssues(
      effectiveGuestEnv,
      [
        ...GUEST_REQUIRED_KEYS,
        "NEXT_PUBLIC_SUPABASE_URL",
        "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
      ],
      "GUEST",
    ),
  );
  issues.push(
    ...collectRequiredKeysIssues(
      effectiveAdminEnv,
      [
        ...ADMIN_REQUIRED_KEYS,
        "NEXT_PUBLIC_SUPABASE_URL",
        "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
      ],
      "ADMIN",
    ),
  );

  const guestOriginRaw = readTrimmed(effectiveGuestEnv, "GUEST_APP_ORIGIN");
  const guestOriginCheck =
    guestOriginRaw !== null
      ? validateAppOriginValue(guestOriginRaw, "GUEST_APP_ORIGIN", true)
      : { url: null, issue: null };
  if (guestOriginCheck.issue) {
    issues.push(guestOriginCheck.issue);
  }

  const adminOriginRaw = readTrimmed(effectiveAdminEnv, "ADMIN_APP_ORIGIN");
  const adminOriginCheck =
    adminOriginRaw !== null
      ? validateAppOriginValue(adminOriginRaw, "ADMIN_APP_ORIGIN", true)
      : { url: null, issue: null };
  if (adminOriginCheck.issue) {
    issues.push(adminOriginCheck.issue);
  }

  if (
    guestOriginCheck.url &&
    adminOriginCheck.url &&
    guestOriginCheck.url.hostname.toLowerCase() ===
      adminOriginCheck.url.hostname.toLowerCase()
  ) {
    issues.push({
      code: "SHARED_GUEST_ADMIN_HOSTNAME_FORBIDDEN",
      keys: ["GUEST_APP_ORIGIN", "ADMIN_APP_ORIGIN"],
      message:
        "Guest and admin applications must use distinct HTTPS hostnames outside local tests.",
    });
  }

  const guestDbRaw = readTrimmed(effectiveGuestEnv, "GUEST_DATABASE_URL");
  const guestDbCheck =
    guestDbRaw !== null
      ? validateDatabaseUrlValue(guestDbRaw, "GUEST_DATABASE_URL", "guest", true)
      : { info: null, issue: null };
  if (guestDbCheck.issue) {
    issues.push(guestDbCheck.issue);
  }

  const adminDbRaw = readTrimmed(effectiveAdminEnv, "ADMIN_DATABASE_URL");
  const adminDbCheck =
    adminDbRaw !== null
      ? validateDatabaseUrlValue(adminDbRaw, "ADMIN_DATABASE_URL", "admin", true)
      : { info: null, issue: null };
  if (adminDbCheck.issue) {
    issues.push(adminDbCheck.issue);
  }

  if (
    guestDbCheck.info &&
    adminDbCheck.info &&
    guestDbCheck.info.canonicalTarget !== adminDbCheck.info.canonicalTarget
  ) {
    issues.push({
      code: "GUEST_ADMIN_DATABASE_BACKEND_MISMATCH",
      keys: ["GUEST_DATABASE_URL", "ADMIN_DATABASE_URL"],
      message:
        "Guest and admin applications within the same environment must connect to the same database backend.",
    });
  }

  const guestSecret = readTrimmed(effectiveGuestEnv, "GUEST_ORDER_TOKEN_SECRET");
  if (guestSecret !== null && guestSecret.length < MIN_GUEST_ORDER_TOKEN_SECRET_LENGTH) {
    issues.push({
      code: "WEAK_ORDER_TOKEN_SECRET",
      keys: ["GUEST_ORDER_TOKEN_SECRET"],
      message: `GUEST_ORDER_TOKEN_SECRET must be at least ${MIN_GUEST_ORDER_TOKEN_SECRET_LENGTH} characters.`,
    });
  }

  const hostEmail = readTrimmed(effectiveAdminEnv, "ADMIN_AUTHORIZED_HOST_EMAIL");
  if (hostEmail !== null && !BASIC_EMAIL_PATTERN.test(hostEmail)) {
    issues.push({
      code: "INVALID_AUTHORIZED_HOST_EMAIL",
      keys: ["ADMIN_AUTHORIZED_HOST_EMAIL"],
      message: "ADMIN_AUTHORIZED_HOST_EMAIL must be a valid email address.",
    });
  }

  const guestPublic = evaluatePublicBrowserConfig(effectiveGuestEnv, true);
  issues.push(...guestPublic.issues);
  const adminPublic = evaluatePublicBrowserConfig(effectiveAdminEnv, true);
  issues.push(...adminPublic.issues);

  if (
    guestPublic.config.supabaseUrl !== null &&
    adminPublic.config.supabaseUrl !== null &&
    guestPublic.config.supabaseUrl !== adminPublic.config.supabaseUrl
  ) {
    issues.push({
      code: "GUEST_ADMIN_SUPABASE_URL_MISMATCH",
      keys: ["NEXT_PUBLIC_SUPABASE_URL"],
      message:
        "Guest and admin applications within the same environment must share NEXT_PUBLIC_SUPABASE_URL.",
    });
  }

  if (
    guestPublic.config.supabasePublishableKey !== null &&
    adminPublic.config.supabasePublishableKey !== null &&
    guestPublic.config.supabasePublishableKey !==
      adminPublic.config.supabasePublishableKey
  ) {
    issues.push({
      code: "GUEST_ADMIN_SUPABASE_PUBLISHABLE_KEY_MISMATCH",
      keys: ["NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"],
      message:
        "Guest and admin applications within the same environment must share NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY.",
    });
  }

  if (
    guestPublic.supabaseProjectRef !== null &&
    guestDbCheck.info?.supabaseProjectRef !== null &&
    guestDbCheck.info?.supabaseProjectRef !== undefined &&
    guestPublic.supabaseProjectRef !== guestDbCheck.info.supabaseProjectRef
  ) {
    issues.push({
      code: "SUPABASE_PROJECT_REF_MISMATCH",
      keys: ["NEXT_PUBLIC_SUPABASE_URL", "GUEST_DATABASE_URL"],
      message:
        "NEXT_PUBLIC_SUPABASE_URL and GUEST_DATABASE_URL reference different Supabase projects.",
    });
  }

  if (
    adminPublic.supabaseProjectRef !== null &&
    adminDbCheck.info?.supabaseProjectRef !== null &&
    adminDbCheck.info?.supabaseProjectRef !== undefined &&
    adminPublic.supabaseProjectRef !== adminDbCheck.info.supabaseProjectRef
  ) {
    issues.push({
      code: "SUPABASE_PROJECT_REF_MISMATCH",
      keys: ["NEXT_PUBLIC_SUPABASE_URL", "ADMIN_DATABASE_URL"],
      message:
        "NEXT_PUBLIC_SUPABASE_URL and ADMIN_DATABASE_URL reference different Supabase projects.",
    });
  }

  const guestRealtime = extractRealtimePublicCoordinates(effectiveGuestEnv);
  if (guestRealtime.issue) {
    issues.push(guestRealtime.issue);
  }
  const adminRealtime = extractRealtimePublicCoordinates(effectiveAdminEnv);
  if (adminRealtime.issue) {
    issues.push(adminRealtime.issue);
  }

  if (guestRealtime.coords && adminRealtime.coords) {
    if (
      guestRealtime.coords.x !== adminRealtime.coords.x ||
      guestRealtime.coords.y !== adminRealtime.coords.y ||
      (guestRealtime.coords.kid !== undefined &&
        adminRealtime.coords.kid !== undefined &&
        guestRealtime.coords.kid !== adminRealtime.coords.kid)
    ) {
      issues.push({
        code: "GUEST_ADMIN_REALTIME_SIGNING_KEY_MISMATCH",
        keys: ["REALTIME_SIGNING_PRIVATE_KEY_JWK"],
        message:
          "Guest and admin applications within the same environment must share the same ES256 Realtime signing keypair.",
      });
    }
  }

  let adminAuthCallbackUrl = "";
  if (adminOriginCheck.url) {
    adminAuthCallbackUrl = new URL("/auth/callback", adminOriginCheck.url).href;
    if (
      adminOriginCheck.url.protocol !== "https:" ||
      adminAuthCallbackUrl !== `${adminOriginCheck.url.origin}/auth/callback`
    ) {
      issues.push({
        code: "INVALID_ADMIN_AUTH_CALLBACK_URL",
        keys: ["ADMIN_APP_ORIGIN"],
        message: "Admin OAuth callback URL must derive to an exact HTTPS /auth/callback endpoint.",
      });
    }

    const declaredCallback = readTrimmed(effectiveAdminEnv, "ADMIN_AUTH_CALLBACK_URL");
    if (declaredCallback !== null && declaredCallback !== adminAuthCallbackUrl) {
      issues.push({
        code: "ADMIN_AUTH_CALLBACK_URL_MISMATCH",
        keys: ["ADMIN_AUTH_CALLBACK_URL", "ADMIN_APP_ORIGIN"],
        message: "ADMIN_AUTH_CALLBACK_URL must exactly match ${ADMIN_APP_ORIGIN}/auth/callback.",
      });
    }
  }

  if (issues.length > 0 || !guestOriginCheck.url || !adminOriginCheck.url || !guestPublic.config.supabaseUrl) {
    return {
      ok: false,
      target,
      issues,
    };
  }

  return {
    ok: true,
    target,
    dataEnvironment: target === "preview" ? "development" : "production",
    guestOrigin: guestOriginCheck.url.origin,
    adminOrigin: adminOriginCheck.url.origin,
    adminAuthCallbackUrl,
    supabaseUrl: guestPublic.config.supabaseUrl,
    supabaseProjectRef: guestPublic.supabaseProjectRef,
  };
}

function parseHostnameOrNull(raw: string | null): string | null {
  if (raw === null) {
    return null;
  }
  const url = safeParseUrl(raw);
  return url ? url.hostname.toLowerCase() : null;
}

function parseDbCanonicalTargetOrNull(raw: string | null): string | null {
  if (raw === null) {
    return null;
  }
  const url = safeParseUrl(raw);
  if (!url || (url.protocol !== "postgres:" && url.protocol !== "postgresql:") || !url.hostname) {
    return null;
  }
  try {
    const decodedUsername = decodeURIComponent(url.username).trim();
    const ref = extractDatabaseSupabaseProjectRef(url, decodedUsername);
    return computeCanonicalDatabaseTarget(url, ref);
  } catch {
    return null;
  }
}

export function validateEnvironmentIsolation(
  input: EnvironmentIsolationInput,
): EnvironmentIsolationValidationResult {
  assertServerOnly();
  const issues: ReleaseValidationIssue[] = [];

  const previewResult = validateReleaseEnvironment({
    target: "preview",
    ...input.preview,
  });
  if (!previewResult.ok) {
    for (const issue of previewResult.issues) {
      issues.push({
        code: `PREVIEW_${issue.code}`,
        keys: issue.keys,
        message: `[preview] ${issue.message}`,
      });
    }
  }

  const productionResult = validateReleaseEnvironment({
    target: "production",
    ...input.production,
  });
  if (!productionResult.ok) {
    for (const issue of productionResult.issues) {
      issues.push({
        code: `PRODUCTION_${issue.code}`,
        keys: issue.keys,
        message: `[production] ${issue.message}`,
      });
    }
  }

  const previewHosts = new Set(
    [
      parseHostnameOrNull(readTrimmed(input.preview.guestEnv, "GUEST_APP_ORIGIN")),
      parseHostnameOrNull(readTrimmed(input.preview.adminEnv, "ADMIN_APP_ORIGIN")),
    ].filter((host): host is string => host !== null),
  );
  const productionHosts = [
    parseHostnameOrNull(readTrimmed(input.production.guestEnv, "GUEST_APP_ORIGIN")),
    parseHostnameOrNull(readTrimmed(input.production.adminEnv, "ADMIN_APP_ORIGIN")),
  ].filter((host): host is string => host !== null);

  if (productionHosts.some((host) => previewHosts.has(host))) {
    issues.push({
      code: "ISOLATION_SHARED_APP_HOSTNAME",
      keys: ["GUEST_APP_ORIGIN", "ADMIN_APP_ORIGIN"],
      message: "Preview and production deployments must not share guest or admin hostnames.",
    });
  }

  const previewSupabaseHosts = new Set(
    [
      parseHostnameOrNull(readTrimmed(input.preview.guestEnv, "NEXT_PUBLIC_SUPABASE_URL")),
      parseHostnameOrNull(readTrimmed(input.preview.adminEnv, "NEXT_PUBLIC_SUPABASE_URL")),
    ].filter((host): host is string => host !== null),
  );
  const productionSupabaseHosts = [
    parseHostnameOrNull(readTrimmed(input.production.guestEnv, "NEXT_PUBLIC_SUPABASE_URL")),
    parseHostnameOrNull(readTrimmed(input.production.adminEnv, "NEXT_PUBLIC_SUPABASE_URL")),
  ].filter((host): host is string => host !== null);

  if (productionSupabaseHosts.some((host) => previewSupabaseHosts.has(host))) {
    issues.push({
      code: "ISOLATION_SHARED_SUPABASE_PROJECT",
      keys: ["NEXT_PUBLIC_SUPABASE_URL"],
      message: "Preview and production deployments must use separate Supabase projects.",
    });
  }

  const previewPublishableKeys = new Set(
    [
      readTrimmed(input.preview.guestEnv, "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"),
      readTrimmed(input.preview.adminEnv, "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"),
    ].filter((key): key is string => key !== null),
  );
  const productionPublishableKeys = [
    readTrimmed(input.production.guestEnv, "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"),
    readTrimmed(input.production.adminEnv, "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"),
  ].filter((key): key is string => key !== null);

  if (productionPublishableKeys.some((key) => previewPublishableKeys.has(key))) {
    issues.push({
      code: "ISOLATION_SHARED_SUPABASE_PUBLISHABLE_KEY",
      keys: ["NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"],
      message:
        "Preview and production deployments must not share NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY.",
    });
  }

  const previewDbTargets = new Set(
    [
      parseDbCanonicalTargetOrNull(readTrimmed(input.preview.guestEnv, "GUEST_DATABASE_URL")),
      parseDbCanonicalTargetOrNull(readTrimmed(input.preview.adminEnv, "ADMIN_DATABASE_URL")),
    ].filter((target): target is string => target !== null),
  );
  const productionDbTargets = [
    parseDbCanonicalTargetOrNull(readTrimmed(input.production.guestEnv, "GUEST_DATABASE_URL")),
    parseDbCanonicalTargetOrNull(readTrimmed(input.production.adminEnv, "ADMIN_DATABASE_URL")),
  ].filter((target): target is string => target !== null);

  if (productionDbTargets.some((target) => previewDbTargets.has(target))) {
    issues.push({
      code: "ISOLATION_SHARED_DATABASE_TARGET",
      keys: ["GUEST_DATABASE_URL", "ADMIN_DATABASE_URL"],
      message: "Preview and production deployments must connect to separate database backends.",
    });
  }

  const previewOrderSecret = readTrimmed(input.preview.guestEnv, "GUEST_ORDER_TOKEN_SECRET");
  const productionOrderSecret = readTrimmed(input.production.guestEnv, "GUEST_ORDER_TOKEN_SECRET");
  if (
    previewOrderSecret !== null &&
    productionOrderSecret !== null &&
    previewOrderSecret === productionOrderSecret
  ) {
    issues.push({
      code: "ISOLATION_SHARED_GUEST_ORDER_TOKEN_SECRET",
      keys: ["GUEST_ORDER_TOKEN_SECRET"],
      message: "Preview and production deployments must not share GUEST_ORDER_TOKEN_SECRET.",
    });
  }

  const previewSigning = extractRealtimePublicCoordinates(input.preview.guestEnv).coords ??
    extractRealtimePublicCoordinates(input.preview.adminEnv).coords;
  const productionSigning = extractRealtimePublicCoordinates(input.production.guestEnv).coords ??
    extractRealtimePublicCoordinates(input.production.adminEnv).coords;

  if (
    previewSigning &&
    productionSigning &&
    previewSigning.x === productionSigning.x &&
    previewSigning.y === productionSigning.y
  ) {
    issues.push({
      code: "ISOLATION_SHARED_REALTIME_SIGNING_KEY",
      keys: ["REALTIME_SIGNING_PRIVATE_KEY_JWK"],
      message:
        "Preview and production deployments must use distinct ES256 Realtime signing keypairs.",
    });
  }

  const previewHostEmail = readTrimmed(
    input.preview.adminEnv,
    "ADMIN_AUTHORIZED_HOST_EMAIL",
  )?.toLowerCase();
  const productionHostEmail = readTrimmed(
    input.production.adminEnv,
    "ADMIN_AUTHORIZED_HOST_EMAIL",
  )?.toLowerCase();

  if (
    previewHostEmail !== undefined &&
    productionHostEmail !== undefined &&
    previewHostEmail === productionHostEmail
  ) {
    issues.push({
      code: "ISOLATION_SHARED_AUTHORIZED_HOST_EMAIL",
      keys: ["ADMIN_AUTHORIZED_HOST_EMAIL"],
      message:
        "Preview/development and production deployments must use separate authorized host identities.",
    });
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return { ok: true };
}
