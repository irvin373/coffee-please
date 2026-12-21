import { createHash, createHmac } from "node:crypto";
import { assertServerOnly } from "./boundary.js";

const MIN_TOKEN_SECRET_LENGTH = 16;

function requireValidTokenSecret(secret: string): string {
  assertServerOnly();
  if (typeof secret !== "string" || secret.trim().length < MIN_TOKEN_SECRET_LENGTH) {
    throw new Error(
      `Order token secret must be at least ${MIN_TOKEN_SECRET_LENGTH} non-whitespace characters.`,
    );
  }
  return secret.trim();
}

export function deriveOrderSubmissionDigest(
  orderTokenSecret: string,
  normalizedSubmissionKey: string,
): string {
  const secret = requireValidTokenSecret(orderTokenSecret);
  return createHmac("sha256", secret)
    .update(`coffee-please:submission-digest:v1:${normalizedSubmissionKey}`)
    .digest("hex");
}

export function deriveOrderBearerToken(
  orderTokenSecret: string,
  orderId: string,
  normalizedSubmissionKey: string,
): string {
  const secret = requireValidTokenSecret(orderTokenSecret);
  return createHmac("sha256", secret)
    .update(
      `coffee-please:guest-bearer-token:v1:${orderId}:${normalizedSubmissionKey}`,
    )
    .digest("base64url");
}

export function deriveOrderTokenDigest(
  orderTokenSecret: string,
  rawBearerToken: string,
): string {
  const secret = requireValidTokenSecret(orderTokenSecret);
  return createHmac("sha256", secret)
    .update(`coffee-please:guest-token-verifier:v1:${rawBearerToken}`)
    .digest("hex");
}

export function deriveCanonicalPayloadDigest(
  canonicalPayloadJson: string,
): string {
  assertServerOnly();
  return createHash("sha256")
    .update(`coffee-please:checkout-payload:v1:${canonicalPayloadJson}`)
    .digest("hex");
}
