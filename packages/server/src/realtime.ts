import { createPrivateKey, sign, type JsonWebKey, type KeyObject } from "node:crypto";
import { assertServerOnly } from "./boundary.js";
import type { SqlDatabase } from "./db.js";
import type { EnvRecord } from "./env.js";
import {
  verifyAuthorizedHostIdentity,
  type HostAuthConfig,
  type HostAuthSession,
} from "./host-orders.js";
import { deriveOrderTokenDigest } from "./crypto.js";
import type { GuestTokenConfig } from "./guest-orders.js";
import { UUID_PATTERN } from "./order-types.js";

export const REALTIME_ROLE = "coffee_realtime";
export const REALTIME_SCOPE_RECEIVE = "receive";
export const REALTIME_EVENT_CHANGED = "changed";
export const REALTIME_MENU_TOPIC = "coffee:menu";
export const REALTIME_HOST_TOPIC = "coffee:host";
export const REALTIME_CREDENTIAL_TTL_SECONDS = 300;

export type RealtimeTopic =
  | typeof REALTIME_MENU_TOPIC
  | typeof REALTIME_HOST_TOPIC
  | `coffee:order:${string}`;

export interface RealtimeSigningConfig {
  readonly privateKey: KeyObject;
  readonly kid?: string;
}

export interface IssuedRealtimeCredential {
  readonly ok: true;
  readonly token: string;
  readonly topic: RealtimeTopic;
  readonly expiresAt: string;
}

export type GuestRealtimeCredentialResult =
  | IssuedRealtimeCredential
  | { readonly ok: false; readonly code: "GUEST_ACCESS_DENIED" };

export type HostRealtimeCredentialResult =
  | IssuedRealtimeCredential
  | { readonly ok: false; readonly code: "HOST_UNAUTHORIZED" };

export function formatOrderRealtimeTopic(orderId: string): `coffee:order:${string}` {
  return `coffee:order:${orderId.trim().toLowerCase()}`;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function readRealtimeSigningConfig(env: EnvRecord): RealtimeSigningConfig | null {
  assertServerOnly();
  const raw = env["REALTIME_SIGNING_PRIVATE_KEY_JWK"];
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    throw new Error("Invalid REALTIME_SIGNING_PRIVATE_KEY_JWK configuration.");
  }

  if (
    !isObjectRecord(parsed) ||
    parsed["kty"] !== "EC" ||
    parsed["crv"] !== "P-256" ||
    typeof parsed["x"] !== "string" ||
    typeof parsed["y"] !== "string"
  ) {
    throw new Error("Invalid REALTIME_SIGNING_PRIVATE_KEY_JWK: expected EC P-256 JWK.");
  }

  if (typeof parsed["d"] !== "string" || parsed["d"].trim().length === 0) {
    throw new Error("Invalid REALTIME_SIGNING_PRIVATE_KEY_JWK: private key component required.");
  }

  if (parsed["alg"] !== undefined && parsed["alg"] !== "ES256") {
    throw new Error("Invalid REALTIME_SIGNING_PRIVATE_KEY_JWK: alg must be ES256 when provided.");
  }

  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey({ key: parsed as JsonWebKey, format: "jwk" });
  } catch {
    throw new Error("Invalid REALTIME_SIGNING_PRIVATE_KEY_JWK key material.");
  }

  if (privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ec") {
    throw new Error("Invalid REALTIME_SIGNING_PRIVATE_KEY_JWK: expected EC private key.");
  }

  const kid = typeof parsed["kid"] === "string" && parsed["kid"].trim().length > 0
    ? parsed["kid"].trim()
    : undefined;

  return { privateKey, kid };
}

function base64UrlJson(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function signRealtimeJwt(
  config: RealtimeSigningConfig,
  topic: RealtimeTopic,
  nowMs: number,
  deadlineMs?: number,
): IssuedRealtimeCredential | null {
  assertServerOnly();
  const iat = Math.floor(nowMs / 1000);
  const maxExp = iat + REALTIME_CREDENTIAL_TTL_SECONDS;
  const deadlineSeconds = deadlineMs === undefined ? maxExp : Math.floor(deadlineMs / 1000);
  const exp = Math.min(maxExp, deadlineSeconds);

  if (exp <= iat) {
    return null;
  }

  const header: Record<string, unknown> = { alg: "ES256", typ: "JWT" };
  if (config.kid) {
    header["kid"] = config.kid;
  }

  const payload: Record<string, unknown> = {
    role: REALTIME_ROLE,
    coffee_topic: topic,
    coffee_scope: REALTIME_SCOPE_RECEIVE,
    iat,
    exp,
  };

  const signingInput = `${base64UrlJson(header)}.${base64UrlJson(payload)}`;
  const signature = sign("sha256", Buffer.from(signingInput, "utf8"), {
    key: config.privateKey,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");

  return {
    ok: true,
    token: `${signingInput}.${signature}`,
    topic,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

export function issueMenuRealtimeCredential(
  signingConfig: RealtimeSigningConfig,
  options: { readonly now?: Date } = {},
): IssuedRealtimeCredential {
  const nowMs = (options.now ?? new Date()).getTime();
  const credential = signRealtimeJwt(signingConfig, REALTIME_MENU_TOPIC, nowMs);
  if (!credential) {
    throw new Error("Failed to issue menu realtime credential.");
  }
  return credential;
}

export async function issueHostRealtimeCredential(
  db: SqlDatabase,
  hostConfig: HostAuthConfig,
  signingConfig: RealtimeSigningConfig,
  session: HostAuthSession | null | undefined,
  options: { readonly now?: Date } = {},
): Promise<HostRealtimeCredentialResult> {
  assertServerOnly();
  const auth = verifyAuthorizedHostIdentity(session, hostConfig);
  if (!auth.authorized || !session) {
    return { ok: false, code: "HOST_UNAUTHORIZED" };
  }

  const providers = session.providers ?? (session.provider ? [session.provider] : []);
  const dbCheck = await db.withTransaction(
    {
      role: "coffee_admin_app",
      settings: {
        "app.authorized_host_email": hostConfig.authorizedHostEmail.trim(),
        "request.jwt.claims": JSON.stringify({
          role: session.role,
          sub: session.subject ?? null,
          email: session.email,
          email_verified: session.emailVerified,
          app_metadata: {
            provider: session.provider,
            providers,
          },
        }),
      },
    },
    async (tx) => {
      const result = await tx.query<{ authorized: boolean; now_ts: Date | string }>(
        `SELECT public.is_authorized_host() AS authorized, public.effective_now() AS now_ts`,
      );
      return result.rows[0];
    },
  );

  if (!dbCheck?.authorized) {
    return { ok: false, code: "HOST_UNAUTHORIZED" };
  }

  const nowMs = options.now ? options.now.getTime() : new Date(dbCheck.now_ts).getTime();
  const credential = signRealtimeJwt(signingConfig, REALTIME_HOST_TOPIC, nowMs);
  if (!credential) {
    return { ok: false, code: "HOST_UNAUTHORIZED" };
  }
  return credential;
}

export async function issueGuestOrderRealtimeCredential(
  db: SqlDatabase,
  guestConfig: GuestTokenConfig,
  signingConfig: RealtimeSigningConfig,
  credentials: { readonly orderId: string; readonly orderToken: string },
): Promise<GuestRealtimeCredentialResult> {
  assertServerOnly();
  const orderId = credentials.orderId?.trim().toLowerCase() ?? "";
  const rawToken = credentials.orderToken?.trim() ?? "";

  if (!UUID_PATTERN.test(orderId) || rawToken.length === 0) {
    return { ok: false, code: "GUEST_ACCESS_DENIED" };
  }

  const tokenDigest = deriveOrderTokenDigest(guestConfig.orderTokenSecret, rawToken);
  const row = await db.withTransaction(
    {
      role: "coffee_guest_app",
      settings: {
        "app.guest_order_id": orderId,
        "app.guest_token_digest": tokenDigest,
      },
    },
    async (tx) => {
      const result = await tx.query<{
        id: string;
        expires_at: Date | string;
        now_ts: Date | string;
      }>(
        `SELECT
           o.id,
           (o.created_at + interval '24 hours') AS expires_at,
           public.effective_now() AS now_ts
         FROM public.orders o
         WHERE o.id = $1`,
        [orderId],
      );
      return result.rows[0] ?? null;
    },
  );

  if (!row) {
    return { ok: false, code: "GUEST_ACCESS_DENIED" };
  }

  const nowMs = new Date(row.now_ts).getTime();
  const deadlineMs = new Date(row.expires_at).getTime();
  if (!Number.isFinite(nowMs) || !Number.isFinite(deadlineMs) || nowMs >= deadlineMs) {
    return { ok: false, code: "GUEST_ACCESS_DENIED" };
  }

  const credential = signRealtimeJwt(
    signingConfig,
    formatOrderRealtimeTopic(row.id),
    nowMs,
    deadlineMs,
  );
  if (!credential) {
    return { ok: false, code: "GUEST_ACCESS_DENIED" };
  }
  return credential;
}
